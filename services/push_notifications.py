import os
import json
import logging
from typing import Optional, List
from sqlalchemy.orm import Session
from pywebpush import webpush, WebPushException
import models

logger = logging.getLogger(__name__)


def _load_env_fallback():
    """Carrega variáveis do arquivo .env local caso não estejam no os.environ."""
    env_file = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
    if os.path.exists(env_file):
        try:
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        k, v = k.strip(), v.strip().strip('"').strip("'")
                        if k and k not in os.environ:
                            os.environ[k] = v
        except Exception:
            pass


_load_env_fallback()

DEFAULT_VAPID_PUBLIC_KEY = "BBRP6hAkINeUwNCNC3HDjjgYw1NRkPIZQ_c3g3cE9Wt0SLQWsvETV4DGgCqXI1ZYan56alcKa6URwayIT0rHT-g"
DEFAULT_VAPID_PRIVATE_KEY = "N43ahZXNAbhAmSNRBdWpTrS9fMELd04v4lAkisme_tI"
DEFAULT_VAPID_CLAIMS_EMAIL = "mailto:suporte@mouraleite.com.br"

VAPID_PUBLIC_KEY = os.getenv("VAPID_PUBLIC_KEY", DEFAULT_VAPID_PUBLIC_KEY)
VAPID_PRIVATE_KEY = os.getenv("VAPID_PRIVATE_KEY", DEFAULT_VAPID_PRIVATE_KEY)
VAPID_CLAIMS_EMAIL = os.getenv("VAPID_CLAIMS_EMAIL", DEFAULT_VAPID_CLAIMS_EMAIL)


def get_vapid_public_key() -> str:
    """Retorna a chave pública VAPID configurada, limpa de aspas ou espaços."""
    raw = os.getenv("VAPID_PUBLIC_KEY", "") or VAPID_PUBLIC_KEY or DEFAULT_VAPID_PUBLIC_KEY
    clean = str(raw).strip().strip('"').strip("'").strip()
    return clean if len(clean) > 50 else DEFAULT_VAPID_PUBLIC_KEY


def send_user_push(
    db: Session,
    user_id: int,
    title: str,
    message: str,
    url: str = "/"
) -> int:
    """
    Envia uma notificação push para todos os navegadores/dispositivos registrados de um usuário.
    Remove automaticamente inscrições expiradas ou canceladas (HTTP 404/410).
    Retorna a quantidade de notificações enviadas com sucesso.
    """
    raw_priv = os.getenv("VAPID_PRIVATE_KEY", "") or VAPID_PRIVATE_KEY or DEFAULT_VAPID_PRIVATE_KEY
    priv_key = str(raw_priv).strip().strip('"').strip("'").strip()
    raw_claims = os.getenv("VAPID_CLAIMS_EMAIL", "") or VAPID_CLAIMS_EMAIL or DEFAULT_VAPID_CLAIMS_EMAIL
    claims_email = str(raw_claims).strip().strip('"').strip("'").strip()

    if not priv_key:
        logger.warning("[WebPush] VAPID_PRIVATE_KEY não configurada. Notificação não enviada.")
        return 0

    subscriptions = db.query(models.PushSubscription).filter(
        models.PushSubscription.user_id == user_id
    ).all()

    if not subscriptions:
        return 0

    payload = json.dumps({
        "title": title,
        "body": message,
        "icon": "/static/icons/icon-192.png",
        "badge": "/static/icons/logo-icon.png",
        "data": {
            "url": url
        }
    })

    vapid_claims = {"sub": claims_email}
    sent_count = 0
    subs_to_delete: List[models.PushSubscription] = []

    for sub in subscriptions:
        sub_info = {
            "endpoint": sub.endpoint,
            "keys": {
                "p256dh": sub.p256dh,
                "auth": sub.auth
            }
        }
        try:
            webpush(
                subscription_info=sub_info,
                data=payload,
                vapid_private_key=priv_key,
                vapid_claims=vapid_claims
            )
            sent_count += 1
        except WebPushException as ex:
            status_code = getattr(getattr(ex, "response", None), "status_code", None)
            if status_code in (404, 410):
                # Inscrição expirada ou dispositivo descadastrado
                logger.info(f"[WebPush] Removendo inscrição expirada (HTTP {status_code}): {sub.endpoint[:40]}...")
                subs_to_delete.append(sub)
            else:
                logger.warning(f"[WebPush] Erro ao enviar push para usuário {user_id} (HTTP {status_code}): {ex}")
        except Exception as e:
            logger.error(f"[WebPush] Falha inesperada ao enviar push: {e}")

    if subs_to_delete:
        try:
            for s in subs_to_delete:
                db.delete(s)
            db.commit()
        except Exception as e:
            db.rollback()
            logger.error(f"[WebPush] Erro ao limpar inscrições expiradas: {e}")

    return sent_count


def notify_user_safe(user_id: Optional[int], title: str, message: str, url: str = "/") -> int:
    """Envia push ao colaborador usando uma sessão própria, sem nunca derrubar a operação principal."""
    if not user_id:
        return 0
    try:
        from database import SessionLocal
        db_bg = SessionLocal()
        try:
            return send_user_push(db=db_bg, user_id=user_id, title=title, message=message, url=url)
        finally:
            db_bg.close()
    except Exception as e:
        logger.error(f"[Push] Erro ao enviar push para usuário {user_id}: {e}")
        return 0


def notify_expense_paid(expense) -> int:
    """Gatilho: despesa paga."""
    try:
        desc = getattr(expense, "provider", None) or getattr(expense, "description", "") or ""
        amount = float(getattr(expense, "amount", 0) or 0)
        message = f"Sua despesa #{expense.id} ({desc} - R$ {amount:.2f}) foi paga."
        return notify_user_safe(expense.user_id, "Reembolso Pago — Moura Leite", message, url="/#expenses")
    except Exception as e:
        logger.error(f"[Push] Erro ao preparar push de pagamento: {e}")
        return 0


def notify_report_generated(user_id: int, report_name: str = "") -> int:
    """Gatilho: relatório de reembolso gerado."""
    extra = f" ({report_name})" if report_name else ""
    message = f"Seu relatório de reembolso{extra} foi gerado. Acesse o sistema para consultar."
    return notify_user_safe(user_id, "Relatório de Reembolso Gerado — Moura Leite", message, url="/#exports")
