"""
Gera services/data/pracas_pedagio_br.json com as praças de pedágio do Brasil
a partir do OpenStreetMap (nós barrier=toll_booth), via Overpass API.

Uso:  python scripts/atualizar_pracas_pedagio.py

Cada praça agrupa as cabines próximas (uma por sentido, em geral) e guarda:
  nome, concessionária, rodovia (ref) e, para cada cabine, lat/lon e a
  direção (graus) para onde a cabine está voltada no OSM.
Rode de vez em quando para pegar praças novas (ex.: free flow).
"""
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
QUERY = """
[out:json][timeout:240];
area["ISO3166-1"="BR"][admin_level=2]->.br;
(node["barrier"="toll_booth"](area.br);)->.n;
.n out body;
way(bn.n)["highway"]["ref"];
out body;
"""
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "services", "data", "pracas_pedagio_br.json")
CLUSTER_M = 400.0


def dist_m(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    dx = math.radians(b[1] - a[1]) * math.cos(lat) * 6371000
    dy = math.radians(b[0] - a[0]) * 6371000
    return math.hypot(dx, dy)


def clean_name(raw):
    n = (raw or "").strip()
    n = re.sub(r"^\s*(pra[çc]a( de)?( ped[aá]gio)?|ped[aá]gio)\s*(de\s+)?", "", n, flags=re.I)
    n = re.sub(r"\(?\s*sentido\s+\w+\s*\)?", "", n, flags=re.I)
    n = re.sub(r"\s*[-–]\s*\d+\s*$", "", n)          # "Guatapará - 1"
    n = re.sub(r"\s+\d+\s*[-–]\s*", " - ", n)          # "Sertãozinho 1 - Entrevias"
    n = re.sub(r"[;:\[\]]", " ", n)
    n = re.sub(r"\s{2,}", " ", n).strip(" -–")
    return n


def parse_dir(v):
    try:
        return float(str(v).strip()) % 360
    except (TypeError, ValueError):
        return None


def main():
    data = urllib.parse.urlencode({"data": QUERY}).encode()
    elements = None
    for attempt in range(3):
        for url in OVERPASS_URLS:
            try:
                req = urllib.request.Request(url, data=data, headers={"User-Agent": "reembolsos-pedagios/1.0"})
                with urllib.request.urlopen(req, timeout=300) as r:
                    elements = json.load(r)["elements"]
                break
            except Exception as e:  # servidor ocupado: tenta o próximo
                print(f"{url}: {e}", file=sys.stderr)
                time.sleep(5 * (attempt + 1))
        if elements is not None:
            break
    if not elements:
        raise SystemExit("Overpass indisponível; tente mais tarde.")

    nodes = {e["id"]: e for e in elements if e["type"] == "node"}
    node_ref = {}
    for w in (e for e in elements if e["type"] == "way"):
        ref = (w.get("tags") or {}).get("ref", "").split(";")[0].strip()
        for nid in w.get("nodes", []):
            if nid in nodes and ref and nid not in node_ref:
                node_ref[nid] = ref

    plazas = []
    for nid, n in nodes.items():
        t = n.get("tags") or {}
        if t.get("access") in ("private", "no"):
            continue
        name = clean_name(t.get("name") or t.get("note") or t.get("description") or "")
        booth = {"lat": round(n["lat"], 6), "lon": round(n["lon"], 6)}
        d = parse_dir(t.get("direction"))
        if d is not None:
            booth["dir"] = round(d)
        target = None
        for p in plazas:
            if dist_m((p["lat"], p["lon"]), (n["lat"], n["lon"])) <= CLUSTER_M and \
                    (not name or not p["name"] or p["name"].lower() == name.lower()):
                target = p
                break
        if target is None:
            target = {"name": name, "operator": (t.get("operator") or "").strip(),
                      "ref": node_ref.get(nid, ""), "lat": n["lat"], "lon": n["lon"], "booths": []}
            plazas.append(target)
        target["booths"].append(booth)
        if not target["name"] and name:
            target["name"] = name
        if not target["operator"] and t.get("operator"):
            target["operator"] = t["operator"].strip()
        if not target["ref"] and node_ref.get(nid):
            target["ref"] = node_ref[nid]

    for p in plazas:
        p["lat"] = round(sum(b["lat"] for b in p["booths"]) / len(p["booths"]), 6)
        p["lon"] = round(sum(b["lon"] for b in p["booths"]) / len(p["booths"]), 6)
        p["operator"] = re.sub(r"[;:\[\]]", " ", p["operator"]).strip()

    plazas.sort(key=lambda p: (p["lat"], p["lon"]))
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump({"source": "OpenStreetMap contributors (ODbL)", "plazas": plazas},
                  f, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(plazas)} praças ({len(nodes)} cabines) gravadas em {OUT}", file=sys.stderr)


if __name__ == "__main__":
    main()
