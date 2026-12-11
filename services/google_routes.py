"""
Valor estimado dos pedágios de uma rota pela Google Routes API (computeRoutes, extraComputations TOLLS).

O Google devolve o total da rota (só ida, origem → destino) em BRL, não o valor de cada praça.
Sem a chave GOOGLE_ROUTES_API_KEY, ou se a API falhar, retorna None e a tela segue como antes.
"""
import logging
import os
from typing import Any, Dict, Optional

import requests

logger = logging.getLogger(__name__)

ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"
FIELD_MASK = "routes.travelAdvisory.tollInfo,routes.distanceMeters"


def is_configured() -> bool:
    return bool(os.environ.get("GOOGLE_ROUTES_API_KEY", "").strip())


def _money_to_float(m: Dict[str, Any]) -> float:
    units = float(m.get("units") or 0)
    nanos = float(m.get("nanos") or 0)
    return units + nanos / 1e9


def estimate_tolls(lat_a: float, lon_a: float, lat_b: float, lon_b: float,
                   timeout: float = 8.0) -> Optional[Dict[str, Any]]:
    """
    {"has_tolls": bool, "amount": float|None, "distance_km": float|None} ou None se indisponível.
    amount None com has_tolls True = o Google sabe que há pedágio mas não tem o preço.
    """
    key = os.environ.get("GOOGLE_ROUTES_API_KEY", "").strip()
    if not key:
        return None

    body = {
        "origin": {"location": {"latLng": {"latitude": lat_a, "longitude": lon_a}}},
        "destination": {"location": {"latLng": {"latitude": lat_b, "longitude": lon_b}}},
        "travelMode": "DRIVE",
        "routingPreference": "TRAFFIC_UNAWARE",
        "extraComputations": ["TOLLS"],
        "routeModifiers": {"vehicleInfo": {"emissionType": "GASOLINE"}},
        "languageCode": "pt-BR",
        "regionCode": "BR",
        "units": "METRIC",
    }
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": FIELD_MASK,
    }
    try:
        resp = requests.post(ROUTES_URL, json=body, headers=headers, timeout=timeout)
        if resp.status_code != 200:
            # Não registra o corpo inteiro para não vazar detalhes da chave/projeto.
            logger.warning(f"[google_routes] HTTP {resp.status_code} ao calcular pedágios.")
            return None
        routes = (resp.json() or {}).get("routes") or []
        if not routes:
            return None
        route = routes[0]
        dist_m = route.get("distanceMeters")
        toll_info = (route.get("travelAdvisory") or {}).get("tollInfo")
        if toll_info is None:
            return {"has_tolls": False, "amount": 0.0,
                    "distance_km": round(dist_m / 1000.0, 2) if dist_m else None}

        prices = toll_info.get("estimatedPrice") or []
        amount = None
        brl = [p for p in prices if (p.get("currencyCode") or "").upper() == "BRL"]
        if brl:
            amount = round(sum(_money_to_float(p) for p in brl), 2)
        elif prices:
            logger.info(f"[google_routes] Pedágio em outra moeda ({prices[0].get('currencyCode')}); ignorado.")
        return {"has_tolls": True, "amount": amount,
                "distance_km": round(dist_m / 1000.0, 2) if dist_m else None}
    except Exception as e:
        logger.warning(f"[google_routes] Falha ao consultar pedágios: {e}")
        return None
