"""
Valor estimado dos pedágios de uma rota pela Google Routes API (computeRoutes, extraComputations TOLLS).

O Google devolve o total da rota (só ida, origem → destino) em BRL, não o valor de cada praça.
Sem a chave GOOGLE_ROUTES_API_KEY, ou se a API falhar, retorna None e a tela segue como antes.
"""
import logging
import os
from typing import Any, Dict, List, Optional

import requests

logger = logging.getLogger(__name__)

ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"
FIELD_MASK = "routes.travelAdvisory.tollInfo,routes.distanceMeters"
FIELD_MASK_POLY = FIELD_MASK + ",routes.polyline.encodedPolyline"


def decode_polyline(encoded: str) -> List[List[float]]:
    """Polyline codificada do Google → [[lon, lat], ...] (formato GeoJSON)."""
    coords, idx, lat, lng = [], 0, 0, 0
    n = len(encoded or "")
    while idx < n:
        vals = []
        for _ in range(2):
            shift, result = 0, 0
            while True:
                b = ord(encoded[idx]) - 63
                idx += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            vals.append(~(result >> 1) if result & 1 else result >> 1)
        lat += vals[0]
        lng += vals[1]
        coords.append([lng / 1e5, lat / 1e5])
    return coords


def is_configured() -> bool:
    return bool(os.environ.get("GOOGLE_ROUTES_API_KEY", "").strip())


def _money_to_float(m: Dict[str, Any]) -> float:
    units = float(m.get("units") or 0)
    nanos = float(m.get("nanos") or 0)
    return units + nanos / 1e9


def _waypoint(lat: float, lon: float, heading: Optional[int] = None) -> Dict[str, Any]:
    loc: Dict[str, Any] = {"latLng": {"latitude": lat, "longitude": lon}}
    if heading is not None:
        loc["heading"] = int(heading) % 360
    return {"location": loc}


def toll_passes() -> List[str]:
    """Tags configuradas (ex.: GOOGLE_TOLL_PASSES=BR_SEM_PARAR) para o Google cobrar a tarifa com tag."""
    raw = os.environ.get("GOOGLE_TOLL_PASSES", "").strip()
    return [p.strip().upper() for p in raw.split(",") if p.strip()]


def _compute(origin: Dict[str, Any], dest: Dict[str, Any], passes: Optional[List[str]] = None,
             timeout: float = 8.0, raw: bool = False, polyline: bool = False) -> Optional[Dict[str, Any]]:
    key = os.environ.get("GOOGLE_ROUTES_API_KEY", "").strip()
    if not key:
        return None
    modifiers: Dict[str, Any] = {"vehicleInfo": {"emissionType": "GASOLINE"}}
    if passes:
        modifiers["tollPasses"] = passes
    body = {
        "origin": origin,
        "destination": dest,
        "travelMode": "DRIVE",
        "routingPreference": "TRAFFIC_UNAWARE",
        "extraComputations": ["TOLLS"],
        "routeModifiers": modifiers,
        "languageCode": "pt-BR",
        "regionCode": "BR",
        "units": "METRIC",
    }
    if polyline:
        body["polylineQuality"] = "HIGH_QUALITY"
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": FIELD_MASK_POLY if polyline else FIELD_MASK,
    }
    try:
        resp = requests.post(ROUTES_URL, json=body, headers=headers, timeout=timeout)
        if resp.status_code != 200:
            logger.warning(f"[google_routes] HTTP {resp.status_code} ao calcular pedágios.")
            if raw:
                try:
                    return {"error_status": resp.status_code, "error": (resp.json().get("error") or {}).get("message")}
                except Exception:
                    return {"error_status": resp.status_code}
            return None
        data = resp.json() or {}
        if raw:
            return data
        routes = data.get("routes") or []
        if not routes:
            return None
        route = routes[0]
        dist_m = route.get("distanceMeters")
        dist_km = round(dist_m / 1000.0, 2) if dist_m else None
        toll_info = (route.get("travelAdvisory") or {}).get("tollInfo")
        coords = []
        if polyline:
            try:
                coords = decode_polyline((route.get("polyline") or {}).get("encodedPolyline") or "")
            except Exception:
                coords = []
        if toll_info is None:
            return {"has_tolls": False, "amount": 0.0, "distance_km": dist_km, "coordinates": coords}
        prices = toll_info.get("estimatedPrice") or []
        amount = None
        brl = [p for p in prices if (p.get("currencyCode") or "").upper() == "BRL"]
        if brl:
            amount = round(sum(_money_to_float(p) for p in brl), 2)
        elif prices:
            logger.info(f"[google_routes] Pedágio em outra moeda ({prices[0].get('currencyCode')}); ignorado.")
        return {"has_tolls": True, "amount": amount, "distance_km": dist_km, "coordinates": coords}
    except Exception as e:
        logger.warning(f"[google_routes] Falha ao consultar pedágios: {e}")
        return None


def estimate_tolls(lat_a: float, lon_a: float, lat_b: float, lon_b: float,
                   timeout: float = 8.0, passes: Optional[List[str]] = None) -> Optional[Dict[str, Any]]:
    """
    Total da ida: {"has_tolls": bool, "amount": float|None, "distance_km": float|None} ou None.
    amount None com has_tolls True = o Google sabe que há pedágio mas não tem o preço.
    """
    return _compute(_waypoint(lat_a, lon_a), _waypoint(lat_b, lon_b),
                    passes=toll_passes() if passes is None else passes, timeout=timeout, polyline=True)


def estimate_plaza_tolls(segments: List[Dict[str, Any]], passes: Optional[List[str]] = None,
                         timeout: float = 8.0) -> List[Optional[float]]:
    """Valor de cada praça: o Google calcula só o trecho curto da rota que passa por ela.
    Devolve um valor (ou None) para cada trecho, na mesma ordem."""
    if not segments or not is_configured():
        return []
    from concurrent.futures import ThreadPoolExecutor
    pz = toll_passes() if passes is None else passes

    def one(seg):
        st, en = seg.get("start") or {}, seg.get("end") or {}
        r = _compute(_waypoint(st["lat"], st["lon"], st.get("heading")),
                     _waypoint(en["lat"], en["lon"], en.get("heading")),
                     passes=pz, timeout=timeout)
        if not r or not r.get("has_tolls") or not r.get("amount"):
            return None
        # Trecho curto que virou volta longa (retorno, outra pista): valor não confiável
        if r.get("distance_km") and r["distance_km"] > 8:
            return None
        return r["amount"]

    with ThreadPoolExecutor(max_workers=min(8, len(segments))) as ex:
        return list(ex.map(one, segments[:12])) + [None] * max(0, len(segments) - 12)
