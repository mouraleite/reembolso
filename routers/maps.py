import os
import logging
from typing import Optional, List, Tuple, Dict, Any
from concurrent.futures import ThreadPoolExecutor
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models, auth
from database import get_db
from services import azure_maps, google_routes

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/maps", tags=["maps"])


class RouteRequest(BaseModel):
    origin: str
    dest: str
    origin_coords: Optional[List[float]] = None
    dest_coords: Optional[List[float]] = None


@router.get("/status")
def maps_status(
    check_google: bool = Query(False, description="Faz uma consulta de teste de pedágio no Google (Botucatu → Ribeirão Preto)"),
    current_user: models.User = Depends(auth.get_current_user)
):
    """
    Endpoint de diagnóstico para confirmar o status da integração com o Azure Maps via Entra ID.
    """
    configured = azure_maps.is_azure_maps_configured()
    headers = azure_maps.get_azure_maps_headers() if configured else None
    token_ok = bool(headers and "Authorization" in headers)
    client_id = os.environ.get("AZURE_MAPS_CLIENT_ID", "").strip()

    return {
        "azure_maps_configured": configured,
        "token_obtained": token_ok,
        "active_provider": "azure_maps" if (configured and token_ok) else "fallback_osm",
        "client_id_prefix": (client_id[:8] + "...") if client_id else None,
        "google_routes_configured": google_routes.is_configured(),
        "google_toll_test": (
            google_routes.estimate_tolls(-22.8858, -48.4450, -21.1775, -47.8103)
            if (check_google and google_routes.is_configured()) else None
        ),
    }


@router.get("/tile/{z}/{x}/{y}")
def get_map_tile(z: int, x: int, y: int):
    """
    Proxy leve para entrega de tiles de mapa do Azure Maps Render Tile API
    com autenticação Entra ID gerenciada no backend e fallback para OpenStreetMap.
    """
    try:
        content, media_type = azure_maps.get_map_tile(z=z, x=x, y=y)
        return Response(
            content=content,
            media_type=media_type,
            headers={
                "Cache-Control": "public, max-age=86400, s-maxage=86400, immutable"
            }
        )
    except Exception as e:
        logger.error(f"[maps_router] Erro ao carregar tile {z}/{x}/{y}: {e}")
        raise HTTPException(status_code=502, detail="Erro ao carregar tile do mapa.")


@router.get("/search")
def search_addresses(
    q: str = Query(..., min_length=2, description="Texto para busca ou autocomplete de endereço"),
    limit: int = Query(5, ge=1, le=10),
    lat: Optional[float] = Query(None, ge=-90, le=90, description="Referência para priorizar locais próximos"),
    lon: Optional[float] = Query(None, ge=-180, le=180),
    current_user: models.User = Depends(auth.get_current_user)
):
    """
    Autocomplete de locais: estabelecimentos/empresas e endereços (Azure Maps fuzzy),
    com fallback para OpenStreetMap (Nominatim).
    """
    try:
        results = azure_maps.search_places(query=q, limit=limit, lat=lat, lon=lon)
        provider = results[0].get("provider") if results else ("azure_maps" if azure_maps.is_azure_maps_configured() else "nominatim_fallback")
        return {
            "results": results,
            "provider": provider
        }
    except Exception as e:
        logger.error(f"[maps_router] Erro ao buscar endereços: {e}")
        return {"results": [], "provider": "error"}


@router.get("/reverse")
def reverse_geocoding(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    current_user: models.User = Depends(auth.get_current_user)
):
    """
    Geocodificação reversa para converter latitude/longitude do GPS em endereço legível.
    """
    try:
        res = azure_maps.reverse_geocode(lat=lat, lon=lon)
        if not res:
            raise HTTPException(status_code=404, detail="Endereço não localizado para as coordenadas informadas.")
        return res
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[maps_router] Erro no reverse geocoding: {e}")
        raise HTTPException(status_code=500, detail="Erro ao converter coordenadas em endereço.")


@router.post("/route")
def calculate_route(
    req: RouteRequest,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    """
    Calcula distância e traçado de rota entre origem e destino via Azure Maps Route Directions API.
    Retorna GeoJSON pronto para plotagem no Leaflet, quilometragem e tempo estimado.
    """
    clean_origin = (req.origin or "").strip()
    clean_dest = (req.dest or "").strip()

    if not clean_origin or not clean_dest:
        raise HTTPException(status_code=400, detail="Preencha Ponto Inicial e Final.")

    if clean_origin.lower() == clean_dest.lower():
        raise HTTPException(status_code=400, detail="Ponto Inicial e Final não podem ser iguais.")

    o_coords = tuple(req.origin_coords) if req.origin_coords and len(req.origin_coords) == 2 else None
    d_coords = tuple(req.dest_coords) if req.dest_coords and len(req.dest_coords) == 2 else None

    try:
        # Com as coordenadas já escolhidas, o valor do pedágio (Google) é pedido em paralelo à rota.
        google_future = None
        executor = None
        if o_coords and d_coords and google_routes.is_configured():
            executor = ThreadPoolExecutor(max_workers=1)
            google_future = executor.submit(google_routes.estimate_tolls,
                                            float(o_coords[0]), float(o_coords[1]),
                                            float(d_coords[0]), float(d_coords[1]))
        try:
            route_info = azure_maps.calculate_route(
                origin=clean_origin,
                dest=clean_dest,
                origin_coords=o_coords,
                dest_coords=d_coords
            )
        finally:
            if executor:
                executor.shutdown(wait=False)

        if not route_info or "distance_km" not in route_info:
            raise HTTPException(status_code=500, detail="Não foi possível calcular a rota para os endereços informados.")

        _attach_toll_estimates(route_info, google_future, db)
        return route_info
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except RuntimeError as re:
        raise HTTPException(status_code=502, detail=str(re))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[maps_router] Erro inesperado ao calcular rota: {e}")
        raise HTTPException(status_code=500, detail="Erro interno ao processar rota.")


def _attach_toll_estimates(route_info: Dict[str, Any], google_future, db: Session) -> None:
    """Acrescenta à rota: valor estimado pelo Google (total da ida e por praça) e o último valor
    usado em cada praça (memória das despesas já lançadas). Qualquer falha só deixa os campos vazios."""
    route_info["toll_estimate"] = None
    route_info["toll_memory"] = {}
    segments = route_info.pop("_toll_segments", None) or []

    # 1) Total da rota no Google (já pedido em paralelo, com o traçado detalhado)
    est = None
    try:
        if google_future is not None:
            est = google_future.result(timeout=9)
        elif google_routes.is_configured():
            oc, dc = route_info.get("origin_coords"), route_info.get("dest_coords")
            if oc and dc:
                est = google_routes.estimate_tolls(float(oc[0]), float(oc[1]), float(dc[0]), float(dc[1]))
    except Exception as e:
        logger.warning(f"[maps_router] Estimativa de pedágio do Google indisponível: {e}")

    # 2) Praças: o traçado do Google é bem detalhado; se for o mesmo caminho (distância parecida)
    #    e achar pelo menos as mesmas praças, ele manda (o do Azure às vezes passa longe das cabines).
    try:
        g_coords = (est or {}).get("coordinates") or []
        g_km = (est or {}).get("distance_km") or 0
        a_km = float(route_info.get("distance_km") or 0)
        if g_coords and g_km and a_km and abs(g_km - a_km) <= max(3.0, 0.08 * a_km):
            g_labels, g_segs = azure_maps._plazas_with_segments(g_coords)
            cur = route_info.get("toll_points") or []
            if g_labels and len(g_labels) == len(g_segs) and len(g_labels) >= len(cur):
                route_info["toll_points"] = g_labels
                route_info["toll_sections_count"] = len(g_labels)
                route_info["has_tolls"] = True
                segments = g_segs
    except Exception as e:
        logger.warning(f"[maps_router] Falha ao conferir praças no traçado do Google: {e}")
    if est:
        est.pop("coordinates", None)

    # 3) Valor de cada praça: tarifa de cabine e com tag (Sem Parar e similares têm desconto em
    #    várias concessionárias). Prefere a de tag quando o Google a conhece.
    plaza_values: List[Optional[float]] = []
    cabin_values: List[Optional[float]] = []
    tag_values: List[Optional[float]] = []
    try:
        if segments and len(segments) == len(route_info.get("toll_points") or []):
            tag_passes = google_routes.toll_passes() or ["BR_SEM_PARAR"]
            with ThreadPoolExecutor(max_workers=2) as ex:
                f_cab = ex.submit(google_routes.estimate_plaza_tolls, segments, [])
                f_tag = ex.submit(google_routes.estimate_plaza_tolls, segments, tag_passes)
                cabin_values, tag_values = f_cab.result(timeout=12), f_tag.result(timeout=12)
            plaza_values = [t if t else c for c, t in zip(cabin_values, tag_values)]
    except Exception as e:
        logger.warning(f"[maps_router] Valores por praça do Google indisponíveis: {e}")

    if est or any(v for v in plaza_values):
        route_info["toll_estimate"] = {
            "source": "google",
            "has_tolls": bool((est or {}).get("has_tolls")) or any(v for v in plaza_values),
            "amount": (est or {}).get("amount"),
            "plaza_values": plaza_values,
            "plaza_values_cabin": cabin_values,
            "plaza_values_tag": tag_values,
        }

    # 4) Último valor lançado em cada praça
    try:
        points = route_info.get("toll_points") or []
        if points:
            from toll_utils import plaza_value_memory
            route_info["toll_memory"] = plaza_value_memory(db, points)
    except Exception as e:
        logger.warning(f"[maps_router] Memória de valores por praça indisponível: {e}")
