"""
Identificação das praças de pedágio que ficam no traçado de uma rota.

Usa a base local services/data/pracas_pedagio_br.json (gerada do OpenStreetMap por
scripts/atualizar_pracas_pedagio.py) e compara cada cabine com a linha da rota:
  • a cabine precisa estar a poucos metros da rota;
  • a rota precisa estar seguindo a mesma rodovia (não só cruzando por cima/baixo);
  • em praças que cobram num sentido só, a rota precisa passar no sentido cobrado.
Funciona igual para a rota do Azure Maps e para o fallback OSRM.
"""
import json
import logging
import math
import os
from typing import Any, Dict, List, Optional, Sequence

logger = logging.getLogger(__name__)

_DATA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "pracas_pedagio_br.json")
_plazas_cache: Optional[List[Dict[str, Any]]] = None

# A cabine fica sobre a pista no OSM; a linha da rota passa a poucos metros dela.
# Cabines de alças/acessos ao lado da pista principal ficam a 20–40 m e não contam.
MAX_DIST_M = 20.0           # praça com nome e cabines nos dois sentidos (pista principal)
MAX_DIST_STRICT_M = 12.0    # praça sem nome, de cabine única ou sem direção cadastrada
MAX_AXIS_DIFF_DEG = 45.0    # rota alinhada com a rodovia da cabine (qualquer sentido)
EARTH_R = 6371000.0


def _load_plazas() -> List[Dict[str, Any]]:
    global _plazas_cache
    if _plazas_cache is None:
        try:
            with open(_DATA_FILE, "r", encoding="utf-8") as f:
                _plazas_cache = json.load(f).get("plazas", [])
        except Exception as e:
            logger.warning(f"[toll_plazas] Não foi possível carregar a base de praças: {e}")
            _plazas_cache = []
    return _plazas_cache


def _angle_diff(a: float, b: float) -> float:
    d = abs(a - b) % 360.0
    return 360.0 - d if d > 180.0 else d


def _sentido(bearing: float) -> str:
    b = bearing % 360.0
    if b >= 315 or b < 45:
        return "Norte"
    if b < 135:
        return "Leste"
    if b < 225:
        return "Sul"
    return "Oeste"


def _closest_on_route(lat: float, lon: float, pts: Sequence[Sequence[float]], cum: List[float],
                      i0: int, i1: int):
    """Menor distância (m) do ponto à rota entre os índices i0..i1, com o rumo do trecho e a posição na rota."""
    cos_lat = math.cos(math.radians(lat))
    best = (float("inf"), 0.0, 0.0)
    for i in range(max(i0, 0), min(i1, len(pts) - 1)):
        ax = math.radians(pts[i][0] - lon) * cos_lat * EARTH_R
        ay = math.radians(pts[i][1] - lat) * EARTH_R
        bx = math.radians(pts[i + 1][0] - lon) * cos_lat * EARTH_R
        by = math.radians(pts[i + 1][1] - lat) * EARTH_R
        dx, dy = bx - ax, by - ay
        seg2 = dx * dx + dy * dy
        if seg2 <= 0:
            continue
        t = max(0.0, min(1.0, -(ax * dx + ay * dy) / seg2))
        d = math.hypot(ax + t * dx, ay + t * dy)
        if d < best[0]:
            bearing = (math.degrees(math.atan2(dx, dy)) + 360.0) % 360.0
            best = (d, bearing, cum[i] + t * math.sqrt(seg2))
    return best


def find_toll_plazas(coordinates: Sequence[Sequence[float]], tolerance: float = 1.0) -> List[Dict[str, Any]]:
    """
    Recebe a linha da rota em formato GeoJSON ([lon, lat], ...) e devolve as praças
    cobradas no trajeto, na ordem em que aparecem, cada uma com nome amigável.
    `tolerance` multiplica as distâncias máximas (usado como segunda tentativa).
    """
    pts = [(float(p[0]), float(p[1])) for p in (coordinates or []) if p and len(p) >= 2]
    plazas = _load_plazas()
    if len(pts) < 2 or not plazas:
        return []

    # Distância acumulada ao longo da rota (para ordenar as praças)
    cum = [0.0]
    for i in range(1, len(pts)):
        la = math.radians((pts[i][1] + pts[i - 1][1]) / 2)
        dx = math.radians(pts[i][0] - pts[i - 1][0]) * math.cos(la) * EARTH_R
        dy = math.radians(pts[i][1] - pts[i - 1][1]) * EARTH_R
        cum.append(cum[-1] + math.hypot(dx, dy))

    # Caixas por bloco de pontos para descartar rapidamente praças longe da rota
    margin = 0.003  # ~300 m
    block = 50
    boxes = []
    for s in range(0, len(pts) - 1, block):
        chunk = pts[s:min(s + block + 1, len(pts))]
        boxes.append((s, s + len(chunk) - 1,
                      min(p[0] for p in chunk) - margin, max(p[0] for p in chunk) + margin,
                      min(p[1] for p in chunk) - margin, max(p[1] for p in chunk) + margin))

    found = []
    for plaza in plazas:
        plat, plon = plaza["lat"], plaza["lon"]
        cand = [(a, b) for (a, b, x0, x1, y0, y1) in boxes if x0 <= plon <= x1 and y0 <= plat <= y1]
        if not cand:
            continue

        booths = plaza.get("booths") or [{"lat": plat, "lon": plon}]
        dirs = [b["dir"] for b in booths if b.get("dir") is not None]
        # Cobra nos dois sentidos quando há cabines voltadas para lados opostos
        both_ways = any(_angle_diff(d1, d2) > 120 for d1 in dirs for d2 in dirs)

        limit = (MAX_DIST_M if (plaza.get("name") and len(booths) >= 2) else MAX_DIST_STRICT_M) * tolerance
        best = None
        for b in booths:
            d, bearing, pos = float("inf"), 0.0, 0.0
            for a, z in cand:
                r = _closest_on_route(b["lat"], b["lon"], pts, cum, a, z + 1)
                if r[0] < d:
                    d, bearing, pos = r
            booth_dir = b.get("dir")
            if booth_dir is None:
                if d > MAX_DIST_STRICT_M * tolerance:
                    continue
            else:
                if d > limit:
                    continue
                # Rota precisa seguir a rodovia da cabine (evita viadutos que cruzam a praça)
                axis = min(_angle_diff(bearing, booth_dir), _angle_diff(bearing, (booth_dir + 180) % 360))
                if axis > MAX_AXIS_DIFF_DEG:
                    continue
                # No OSM a cabine fica voltada para o tráfego que chega: sentido cobrado = direção + 180°
                charged = (booth_dir + 180.0) % 360.0
                if not both_ways and _angle_diff(bearing, charged) > 90:
                    continue
            # Sentido: pela cabine (eixo exato da rodovia) quando houver, senão pelo trecho da rota
            travel = bearing if booth_dir is None else (booth_dir + 180.0) % 360.0
            if booth_dir is not None and _angle_diff(bearing, travel) > 90:
                travel = (travel + 180.0) % 360.0
            score = d if booth_dir is None else d + _angle_diff(bearing, travel) * 0.5
            if best is None or score < best[0]:
                best = (score, travel, pos)

        if best is None:
            continue
        found.append({
            "name": plaza.get("name") or "",
            "operator": plaza.get("operator") or "",
            "ref": plaza.get("ref") or "",
            "lat": plat,
            "lon": plon,
            "sentido": _sentido(best[1]),
            "route_pos_m": best[2],
        })

    found.sort(key=lambda p: p["route_pos_m"])
    # Remove duplicatas muito próximas (mesma praça cadastrada duas vezes)
    result = []
    for p in found:
        # Mesma praça cadastrada duas vezes no OSM (ex.: Boituva, ~900 m de distância)
        if result and ((p["route_pos_m"] - result[-1]["route_pos_m"] < 500 and not p["name"]) or
                       (p["route_pos_m"] - result[-1]["route_pos_m"] < 2500 and p["name"] and
                        p["name"].lower() == result[-1]["name"].lower())):
            continue
        result.append(p)
    return result


def format_plaza_label(p: Dict[str, Any]) -> str:
    """Ex.: 'Guatapará Norte - Arteris ViaPaulista (SP-255)'."""
    name = p.get("name") or "Praça de pedágio"
    label = f"{name} {p['sentido']}" if p.get("sentido") else name
    if p.get("operator"):
        label += f" - {p['operator']}"
    if p.get("ref"):
        label += f" ({p['ref']})"
    return label


def plaza_segments(coordinates: Sequence[Sequence[float]], plazas: List[Dict[str, Any]],
                   before_m: float = 2000.0, after_m: float = 1500.0) -> List[Dict[str, Any]]:
    """Para cada praça, um trecho curto da rota que passa por ela (início e fim com o rumo da pista),
    usado para pedir ao Google o valor só daquela praça."""
    pts = [(float(p[0]), float(p[1])) for p in (coordinates or []) if p and len(p) >= 2]
    if len(pts) < 2:
        return []
    cum = [0.0]
    for i in range(1, len(pts)):
        la = math.radians((pts[i][1] + pts[i - 1][1]) / 2)
        dx = math.radians(pts[i][0] - pts[i - 1][0]) * math.cos(la) * EARTH_R
        dy = math.radians(pts[i][1] - pts[i - 1][1]) * EARTH_R
        cum.append(cum[-1] + math.hypot(dx, dy))
    total = cum[-1]

    def at(dist: float):
        dist = max(0.0, min(total, dist))
        i = 1
        while i < len(cum) - 1 and cum[i] < dist:
            i += 1
        a, b = pts[i - 1], pts[i]
        seg = cum[i] - cum[i - 1]
        t = 0.0 if seg <= 0 else (dist - cum[i - 1]) / seg
        lon = a[0] + (b[0] - a[0]) * t
        lat = a[1] + (b[1] - a[1]) * t
        la = math.radians(lat)
        bearing = (math.degrees(math.atan2(math.radians(b[0] - a[0]) * math.cos(la),
                                           math.radians(b[1] - a[1]))) + 360.0) % 360.0
        return {"lat": lat, "lon": lon, "heading": int(round(bearing)) % 360}

    out = []
    for p in plazas:
        pos = float(p.get("route_pos_m") or 0.0)
        out.append({"start": at(pos - before_m), "end": at(pos + after_m)})
    return out
