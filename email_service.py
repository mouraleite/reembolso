import os
import smtplib
import logging
import time
import threading
import html
import base64
import requests
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from email.mime.application import MIMEApplication

logger = logging.getLogger("reembolsos.email")

# ==============================================================================
# CONFIGURAÇÃO DE AMBIENTE E REMETENTE
# ==============================================================================
def is_production() -> bool:
    """
    Verifica se a aplicação está executando em ambiente de produção.
    """
    return bool(
        os.environ.get("VERCEL") or
        os.environ.get("ENVIRONMENT", "").strip().lower() in ("production", "prod") or
        os.environ.get("NODE_ENV", "").strip().lower() == "production"
    )


def _env(*names: str) -> str:
    """Primeiro valor preenchido entre as variáveis de ambiente informadas."""
    for name in names:
        val = os.environ.get(name, "").strip()
        if val:
            return val
    return ""


# O login pela Microsoft (routers/auth.py) usa AZURE_TENANT_ID, AZURE_CLIENT_ID e AZURE_CLIENT_SECRET,
# então elas não podem ser apagadas. Para o e-mail dá para usar outro aplicativo (ex.: o do Integra)
# cadastrando GRAPH_TENANT_ID, GRAPH_CLIENT_ID e GRAPH_CLIENT_SECRET: com as três preenchidas, o e-mail
# usa esse conjunto; senão, usa o mesmo aplicativo do login (AZURE_*).
def _use_graph_app() -> bool:
    return bool(_env("GRAPH_TENANT_ID") and _env("GRAPH_CLIENT_ID") and _env("GRAPH_CLIENT_SECRET"))


def _graph_tenant_id() -> str:
    return _env("GRAPH_TENANT_ID") if _use_graph_app() else _env("AZURE_TENANT_ID")


def _graph_client_id() -> str:
    return _env("GRAPH_CLIENT_ID") if _use_graph_app() else _env("AZURE_CLIENT_ID")


def _graph_client_secret() -> str:
    return _env("GRAPH_CLIENT_SECRET") if _use_graph_app() else _env("AZURE_CLIENT_SECRET")


def get_graph_default_sender() -> str:
    """Caixa padrão (reserva) de envio pelo Graph."""
    if _use_graph_app():
        return _env("GRAPH_MAILBOX", "AZURE_MAIL_SENDER")
    return _env("AZURE_MAIL_SENDER", "GRAPH_MAILBOX")


def get_preferred_sender() -> str:
    """
    Caixa de onde os e-mails devem sair (ex.: financeiro@). Se vazia, usa a caixa padrão.
    Se o Exchange recusar o envio por ela (403), o e-mail sai pela caixa padrão com ela em cópia.
    """
    return _env("AZURE_MAIL_FROM")


def get_sender_email() -> str:
    """
    Retorna o endereço do remetente obtido das variáveis de ambiente.
    Prioridade: AZURE_MAIL_SENDER -> SMTP_FROM -> SMTP_USER.
    Nenhum e-mail fixo é mantido no código.
    """
    return (
        get_preferred_sender() or
        get_graph_default_sender() or
        os.environ.get("SMTP_FROM", "").strip() or
        os.environ.get("SMTP_USER", "").strip()
    )


def is_graph_configured() -> bool:
    """
    Verifica se todas as variáveis necessárias para envio via Microsoft Graph
    estão devidamente preenchidas no ambiente.
    """
    if os.environ.get("GRAPH_MAIL_ENABLED", "true").strip().lower() == "false":
        return False
    sender = get_preferred_sender() or get_graph_default_sender()
    return bool(_graph_tenant_id() and _graph_client_id() and _graph_client_secret() and sender)


def is_smtp_configured() -> bool:
    """
    Verifica se as variáveis mínimas de SMTP estão presentes.
    """
    host = os.environ.get("SMTP_HOST", "").strip()
    sender = get_sender_email()
    return bool(host and sender)


# ==============================================================================
# MICROSOFT GRAPH API: AUTENTICAÇÃO E CACHE DE TOKEN
# ==============================================================================
_token_cache = {
    "access_token": None,
    "expires_at": 0.0
}
_token_lock = threading.Lock()


def get_graph_access_token(force_refresh: bool = False) -> str:
    """
    Obtém o token de acesso OAuth 2.0 para o Microsoft Graph via Client Credentials.
    Guarda o token em cache na memória até próximo de expirar (buffer de 5 minutos).
    
    Atenção: Não valida a claim 'roles' no token, pois a autorização de envio é
    liberada diretamente pelo Exchange Online (RBAC para aplicativos, papel
    'Application Mail.Send') restrita à caixa configurada em AZURE_MAIL_SENDER.
    """
    global _token_cache
    now = time.time()

    with _token_lock:
        if not force_refresh and _token_cache["access_token"] and now < _token_cache["expires_at"]:
            return _token_cache["access_token"]

        tenant_id = _graph_tenant_id()
        client_id = _graph_client_id()
        client_secret = _graph_client_secret()

        if not (tenant_id and client_id and client_secret):
            raise ValueError(
                "Credenciais do Microsoft Entra ID (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET) não configuradas."
            )

        token_url = f"https://login.microsoftonline.com/{tenant_id}/oauth2/v2.0/token"
        payload = {
            "client_id": client_id,
            "client_secret": client_secret,
            "scope": "https://graph.microsoft.com/.default",
            "grant_type": "client_credentials"
        }

        # Não loga dados sensíveis nem segredos
        try:
            resp = requests.post(token_url, data=payload, timeout=15)
        except Exception as exc:
            logger.error(f"Erro de conexão ao solicitar token ao Microsoft Entra ID: {exc}")
            raise RuntimeError("Falha de rede ao conectar com Microsoft Entra ID para autenticação.")

        if resp.status_code != 200:
            logger.error(f"Erro ao obter token do Microsoft Entra ID (Status HTTP {resp.status_code})")
            raise RuntimeError(f"Falha na autenticação OAuth2 com Microsoft Entra ID (Status {resp.status_code})")

        token_data = resp.json()
        access_token = token_data.get("access_token")
        expires_in = int(token_data.get("expires_in", 3600))

        if not access_token:
            logger.error("Resposta do Microsoft Entra ID não continha access_token.")
            raise RuntimeError("Microsoft Entra ID não retornou access_token válido.")

        _token_cache["access_token"] = access_token
        # Renova com margem de segurança de 300 segundos (5 minutos)
        _token_cache["expires_at"] = now + max(60.0, float(expires_in - 300))
        return access_token


# ==============================================================================
# MICROSOFT GRAPH API: UPLOAD EM PARTES PARA ANEXOS GRANDES (> 3 MB)
# ==============================================================================
INLINE_ATTACHMENT_LIMIT = 3 * 1024 * 1024  # Limite do Graph para anexo enviado direto no corpo da requisição


def _attachment_size(att: dict) -> int:
    raw = att.get("raw_bytes")
    if att.get("size") is not None:
        return int(att["size"])
    if raw:
        return len(raw)
    cb = att.get("contentBytes") or ""
    return (len(cb) * 3) // 4


def _attachment_bytes(att: dict) -> bytes:
    raw = att.get("raw_bytes")
    if raw:
        return raw
    cb = att.get("contentBytes") or ""
    return base64.b64decode(cb) if cb else b""


def _send_graph_mail_upload_session(
    sender: str,
    subject: str,
    html_content: str,
    to_recipients: list[str],
    attachments: list[dict],
    cc_recipients: list[str] = None,
) -> bool:
    """
    Envia e-mail com anexos grandes (> 3 MB, ou vários anexos que somados passam de 3 MB)
    via Microsoft Graph API:
    1. Cria mensagem como rascunho: POST /v1.0/users/{sender}/messages
    2. Para cada anexo:
       - até 3 MB: POST /v1.0/users/{sender}/messages/{id}/attachments
       - acima de 3 MB: createUploadSession + upload em blocos (múltiplos de 320 KiB)
    3. Dispara a mensagem: POST /v1.0/users/{sender}/messages/{id}/send
    """
    recipients_payload = [
        {"emailAddress": {"address": email.strip()}}
        for email in to_recipients
        if email and "@" in email
    ]
    if not recipients_payload:
        logger.warning("Nenhum destinatário de e-mail válido fornecido.")
        return False

    token = get_graph_access_token()
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json"
    }

    # 1. Criar mensagem em rascunho
    draft_url = f"https://graph.microsoft.com/v1.0/users/{sender}/messages"
    draft_body = {
        "subject": subject,
        "body": {
            "contentType": "HTML",
            "content": html_content
        },
        "toRecipients": recipients_payload
    }
    if cc_recipients:
        draft_body["ccRecipients"] = [{"emailAddress": {"address": e.strip()}} for e in cc_recipients if e and "@" in e]

    try:
        draft_resp = requests.post(draft_url, json=draft_body, headers=headers, timeout=25)
    except Exception as exc:
        logger.error(f"Erro ao criar rascunho no Graph: {exc}. Envio não será repetido para evitar duplicidade.")
        return False

    if draft_resp.status_code == 401:
        token = get_graph_access_token(force_refresh=True)
        headers["Authorization"] = f"Bearer {token}"
        draft_resp = requests.post(draft_url, json=draft_body, headers=headers, timeout=25)

    if draft_resp.status_code == 403:
        err_msg = (
            f"Acesso negado (403 ErrorAccessDenied) ao criar mensagem no Graph via '{sender}': "
            "a caixa de envio está fora da liberação do Exchange Online (Application Mail.Send / RBAC)."
        )
        logger.error(err_msg)
        raise PermissionError(err_msg)

    if draft_resp.status_code not in (200, 201):
        logger.error(f"Falha ao criar rascunho no Graph (HTTP {draft_resp.status_code}): {draft_resp.text}")
        return False

    message_id = draft_resp.json().get("id")
    if not message_id:
        logger.error("ID do rascunho não retornado pelo Microsoft Graph.")
        return False

    message_url = f"https://graph.microsoft.com/v1.0/users/{sender}/messages/{message_id}"

    def _discard_draft():
        try:
            requests.delete(message_url, headers=headers, timeout=10)
        except Exception:
            pass

    total_size = 0
    try:
        # 2. Anexar cada arquivo ao rascunho
        for att in attachments:
            att_name = att.get("name", "relatorio.pdf")
            content_type = att.get("contentType", "application/pdf")
            att_bytes = _attachment_bytes(att)
            att_size = len(att_bytes)
            if not att_size:
                continue
            total_size += att_size

            if att_size <= INLINE_ATTACHMENT_LIMIT:
                small_resp = requests.post(
                    f"{message_url}/attachments",
                    json={
                        "@odata.type": "#microsoft.graph.fileAttachment",
                        "name": att_name,
                        "contentType": content_type,
                        "contentBytes": base64.b64encode(att_bytes).decode("utf-8"),
                    },
                    headers=headers,
                    timeout=35,
                )
                if small_resp.status_code not in (200, 201):
                    logger.error(f"Falha ao anexar '{att_name}' no Graph (HTTP {small_resp.status_code}): {small_resp.text}")
                    _discard_draft()
                    return False
                continue

            sess_resp = requests.post(
                f"{message_url}/attachments/createUploadSession",
                json={
                    "AttachmentItem": {
                        "attachmentType": "file",
                        "name": att_name,
                        "size": att_size,
                        "contentType": content_type
                    }
                },
                headers=headers,
                timeout=25,
            )
            if sess_resp.status_code not in (200, 201):
                logger.error(f"Falha ao criar sessão de upload no Graph (HTTP {sess_resp.status_code}): {sess_resp.text}")
                _discard_draft()
                return False

            upload_url = sess_resp.json().get("uploadUrl")
            if not upload_url:
                logger.error("URL da sessão de upload não retornada pelo Graph.")
                _discard_draft()
                return False

            # Upload em blocos (múltiplos de 320 KiB = 327.680 bytes)
            CHUNK_SIZE = 320 * 1024
            offset = 0
            while offset < att_size:
                chunk = att_bytes[offset:offset + CHUNK_SIZE]
                chunk_len = len(chunk)
                chunk_headers = {
                    "Content-Length": str(chunk_len),
                    "Content-Range": f"bytes {offset}-{offset + chunk_len - 1}/{att_size}"
                }
                chunk_resp = requests.put(upload_url, data=chunk, headers=chunk_headers, timeout=35)
                if chunk_resp.status_code not in (200, 201, 202):
                    logger.error(f"Falha ao enviar bloco de anexo grande no Graph (HTTP {chunk_resp.status_code}): {chunk_resp.text}")
                    _discard_draft()
                    return False
                offset += chunk_len

        # 3. Enviar a mensagem com todos os anexos
        send_url = f"{message_url}/send"
        send_resp = requests.post(send_url, headers=headers, timeout=25)

        if send_resp.status_code in (200, 202, 204):
            logger.info(
                f"E-mail com {len(attachments)} anexo(s) ({total_size / (1024*1024):.2f} MB) "
                f"enviado com sucesso via Graph para {to_recipients}"
            )
            return True

        if send_resp.status_code == 429:
            retry_after = int(send_resp.headers.get("Retry-After", "5"))
            time.sleep(retry_after)
            send_retry = requests.post(send_url, headers=headers, timeout=25)
            if send_retry.status_code in (200, 202, 204):
                return True

        logger.error(f"Falha ao disparar mensagem com anexos no Graph (HTTP {send_resp.status_code}): {send_resp.text}")
        return False

    except Exception as exc:
        logger.error(f"Exceção durante upload de anexos no Graph: {exc}. Envio não será repetido para evitar duplicidade.")
        _discard_draft()
        return False


# ==============================================================================
# MICROSOFT GRAPH API: DISPARO DE E-MAIL COM RETRY SELETIVO (APENAS 429 E 401)
# ==============================================================================
def _send_graph_mail(
    subject: str,
    html_content: str,
    to_recipients: list[str],
    attachments: list[dict] = None,
    sender: str = None,
    cc_recipients: list[str] = None
) -> bool:
    """
    Dispara e-mail via Microsoft Graph API POST /v1.0/users/{sender}/sendMail.
    - Se houver anexo grande (> 3 MB), roteia automaticamente para Upload Session em blocos.
    - Sucesso esperado: HTTP 202 Accepted.
    - Tratamento de 401: renova o token (force_refresh=True) e tenta novamente 1 vez.
    - Tratamento de 429 (throttling): retry respeitando o header Retry-After.
    - NÃO repete em 5xx ou timeout (evita e-mails duplicados para o colaborador).
    - Tratamento de 403 (ErrorAccessDenied): loga e lança PermissionError claro.
    - Nunca expõe ou loga tokens ou segredos.
    """
    sender = (sender or get_graph_default_sender()).strip()
    if not sender:
        raise ValueError("Variável de ambiente AZURE_MAIL_SENDER não está configurada.")

    # Anexo maior que 3 MB, ou vários anexos que somados passam de 3 MB, não cabem
    # numa única chamada sendMail: monta a mensagem como rascunho e anexa um a um.
    if attachments:
        sizes = [_attachment_size(att) for att in attachments]
        if any(s > INLINE_ATTACHMENT_LIMIT for s in sizes) or sum(sizes) > INLINE_ATTACHMENT_LIMIT:
            logger.info(
                f"{len(attachments)} anexo(s) somando {sum(sizes) / (1024*1024):.2f} MB. "
                "Utilizando rascunho + Upload Session do Microsoft Graph."
            )
            return _send_graph_mail_upload_session(
                sender=sender,
                subject=subject,
                html_content=html_content,
                to_recipients=to_recipients,
                attachments=attachments,
                cc_recipients=cc_recipients
            )

    recipients_payload = [
        {"emailAddress": {"address": email.strip()}}
        for email in to_recipients
        if email and "@" in email
    ]
    if not recipients_payload:
        logger.warning("Nenhum destinatário de e-mail válido fornecido.")
        return False

    message_payload = {
        "subject": subject,
        "body": {
            "contentType": "HTML",
            "content": html_content
        },
        "toRecipients": recipients_payload
    }
    if cc_recipients:
        message_payload["ccRecipients"] = [{"emailAddress": {"address": e.strip()}} for e in cc_recipients if e and "@" in e]

    if attachments:
        # Prepara anexos inline (apenas @odata.type, name, contentType e contentBytes)
        clean_attachments = []
        for att in attachments:
            clean_att = {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "name": att.get("name", "anexo.pdf"),
                "contentType": att.get("contentType", "application/pdf"),
                "contentBytes": att.get("contentBytes") or base64.b64encode(_attachment_bytes(att)).decode("utf-8")
            }
            clean_attachments.append(clean_att)
        message_payload["attachments"] = clean_attachments

    request_body = {
        "message": message_payload,
        "saveToSentItems": True
    }

    send_url = f"https://graph.microsoft.com/v1.0/users/{sender}/sendMail"

    max_retries = 3
    token_refreshed = False

    for attempt in range(1, max_retries + 1):
        try:
            token = get_graph_access_token()
            headers = {
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json"
            }

            resp = requests.post(send_url, json=request_body, headers=headers, timeout=25)

            # Sucesso esperado: 202 Accepted (ou 200/204)
            if resp.status_code in (200, 202, 204):
                logger.info(f"E-mail enviado com sucesso via Microsoft Graph para {to_recipients} a partir de {sender}")
                return True

            # 401 Unauthorized: token expirado ou inválido -> renova uma vez
            if resp.status_code == 401 and not token_refreshed:
                token_refreshed = True
                logger.warning("Token do Microsoft Graph inválido/expirado (401). Renovando token e tentando novamente...")
                get_graph_access_token(force_refresh=True)
                continue

            # 403 Forbidden: ErrorAccessDenied
            if resp.status_code == 403:
                err_msg = (
                    f"Acesso negado (403 ErrorAccessDenied) ao enviar e-mail a partir de '{sender}': "
                    "a caixa de envio está fora da liberação ou sem o papel "
                    "'Application Mail.Send' concedido no Exchange Online (RBAC para aplicativos)."
                )
                logger.error(err_msg)
                raise PermissionError(err_msg)

            # 429 Too Many Requests (throttling): retry com respeito estrito ao Retry-After
            if resp.status_code == 429:
                if attempt < max_retries:
                    retry_after = resp.headers.get("Retry-After")
                    if retry_after and retry_after.isdigit():
                        wait_sec = min(int(retry_after), 60)
                    else:
                        wait_sec = 2 ** attempt
                    logger.warning(
                        f"Microsoft Graph retornou 429 (throttling) na tentativa {attempt}/{max_retries}. "
                        f"Aguardando {wait_sec}s conforme Retry-After antes de tentar novamente..."
                    )
                    time.sleep(wait_sec)
                    continue
                else:
                    logger.error("Limite de taxa do Microsoft Graph (429) excedido após tentativas.")
                    return False

            # Qualquer outro erro (5xx de servidor, 400, etc.): NÃO REPETIR para evitar envio duplicado ao colaborador
            logger.error(
                f"Erro no envio de e-mail via Microsoft Graph (Status {resp.status_code}): {resp.text}. "
                "Envio não será repetido para evitar duplicidade de mensagens."
            )
            return False

        except PermissionError:
            raise
        except Exception as exc:
            # Em caso de timeout ou falha de rede pós-envio, não repetir: o Graph pode ter processado o e-mail
            logger.error(
                f"Exceção de comunicação ao enviar via Microsoft Graph: {exc}. "
                "Envio não será repetido para evitar duplicidade de e-mails recebidos."
            )
            return False

    return False


# ==============================================================================
# SMTP FALLBACK (CASO O GRAPH NÃO ESTEJA CONFIGURADO)
# ==============================================================================
def _send_smtp_mail(
    subject: str,
    html_content: str,
    text_content: str,
    to_recipients: list[str],
    attachments: list[dict] = None
) -> bool:
    """
    Fallback de envio via SMTP caso o servidor SMTP esteja configurado.
    """
    host = os.environ.get("SMTP_HOST", "").strip()
    port = int(os.environ.get("SMTP_PORT", 587))
    user = os.environ.get("SMTP_USER", "").strip()
    password = os.environ.get("SMTP_PASSWORD", "").strip()
    sender = get_sender_email()
    tls = os.environ.get("SMTP_TLS", "true").lower() in ("true", "1", "yes")

    if not (host and sender):
        logger.warning("SMTP não totalmente configurado (necessário SMTP_HOST e remetente).")
        return False

    try:
        msg = MIMEMultipart("mixed")
        msg["Subject"] = subject
        msg["From"] = sender
        msg["To"] = ", ".join(to_recipients)

        body_part = MIMEMultipart("alternative")
        if text_content:
            body_part.attach(MIMEText(text_content, "plain", "utf-8"))
        if html_content:
            body_part.attach(MIMEText(html_content, "html", "utf-8"))
        msg.attach(body_part)

        if attachments:
            for att in attachments:
                raw_data = att.get("raw_bytes")
                if not raw_data and att.get("contentBytes"):
                    raw_data = base64.b64decode(att["contentBytes"])
                if raw_data:
                    filename = att.get("name", "anexo.pdf")
                    mime_att = MIMEApplication(raw_data, _subtype="pdf")
                    mime_att.add_header("Content-Disposition", "attachment", filename=filename)
                    msg.attach(mime_att)

        with smtplib.SMTP(host, port, timeout=15) as server:
            if tls:
                server.starttls()
            if user and password:
                server.login(user, password)
            server.sendmail(sender, to_recipients, msg.as_string())

        logger.info(f"E-mail enviado via SMTP com sucesso para {to_recipients}")
        return True
    except Exception as exc:
        logger.error(f"Falha ao enviar e-mail via SMTP para {to_recipients}: {exc}")
        return False


def _send_graph_with_preferred_sender(
    subject: str,
    html_content: str,
    to_recipients: list[str],
    attachments: list[dict] = None
) -> bool:
    """
    Envia pela caixa preferida (AZURE_MAIL_FROM, ex.: financeiro@). Se o Exchange recusar (403,
    caixa não liberada para o aplicativo), reenvia pela caixa padrão (AZURE_MAIL_SENDER) com a
    caixa preferida em cópia, do mesmo jeito que o Integra faz.
    """
    preferred = get_preferred_sender()
    default = get_graph_default_sender()

    if not preferred or not default or preferred.lower() == default.lower():
        return _send_graph_mail(
            subject=subject,
            html_content=html_content,
            to_recipients=to_recipients,
            attachments=attachments,
            sender=preferred or default
        )

    try:
        return _send_graph_mail(
            subject=subject,
            html_content=html_content,
            to_recipients=to_recipients,
            attachments=attachments,
            sender=preferred
        )
    except PermissionError as exc:
        logger.warning(
            f"Envio por '{preferred}' recusado pelo Exchange ({exc}). "
            f"Reenviando pela caixa padrão '{default}' com '{preferred}' em cópia."
        )
        cc = [] if preferred.lower() in [r.lower() for r in to_recipients] else [preferred]
        return _send_graph_mail(
            subject=subject,
            html_content=html_content,
            to_recipients=to_recipients,
            attachments=attachments,
            sender=default,
            cc_recipients=cc
        )


# ==============================================================================
# DISPATCHER PRINCIPAL
# ==============================================================================
def send_email(
    subject: str,
    html_content: str,
    text_content: str,
    to_recipients: list[str],
    attachments: list[dict] = None
) -> bool:
    """
    Ponto central de envio de e-mails do sistema:
    1. Se o Microsoft Graph estiver configurado, utiliza a API do Graph.
    2. Se não, caso haja SMTP configurado, utiliza SMTP.
    3. Em produção, se nenhuma credencial estiver configurada, LANÇA ERRO (não simula).
    4. Em desenvolvimento local offline/sem credenciais, registra a simulação no log e retorna True.
    """
    valid_recipients = [r.strip() for r in to_recipients if r and "@" in r]
    if not valid_recipients:
        logger.warning(f"Nenhum destinatário válido informado para o e-mail: '{subject}'")
        return False

    if is_graph_configured():
        return _send_graph_with_preferred_sender(
            subject=subject,
            html_content=html_content,
            to_recipients=valid_recipients,
            attachments=attachments
        )
    elif is_smtp_configured():
        return _send_smtp_mail(
            subject=subject,
            html_content=html_content,
            text_content=text_content,
            to_recipients=valid_recipients,
            attachments=attachments
        )
    else:
        # Em produção, ausência de credenciais é erro crítico
        if is_production():
            err_msg = (
                "Falha no envio de e-mail em produção: credenciais do Microsoft Graph não configuradas. "
                "As variáveis de ambiente AZURE_MAIL_SENDER, AZURE_TENANT_ID, AZURE_CLIENT_ID e AZURE_CLIENT_SECRET "
                "são estritamente obrigatórias no ambiente de produção."
            )
            logger.error(err_msg)
            raise RuntimeError(err_msg)

        logger.info(
            f"[SIMULAÇÃO E-MAIL] Para: {valid_recipients} | Assunto: {subject} "
            f"(AZURE_MAIL_SENDER e SMTP não configurados no ambiente local)"
        )
        print(f"[E-mail Simulado] Para: {valid_recipients} | Assunto: {subject}")
        return True


# ==============================================================================
# FUNÇÕES DE NEGÓCIO DE E-MAIL
# ==============================================================================
def send_rejection_email(
    user_name: str,
    user_email: str,
    expense_id: int,
    amount: float,
    description: str,
    rejection_reason: str,
    reviewer_name: str
) -> bool:
    """
    Envia e-mail automático para o usuário quando sua despesa for rejeitada.
    Todos os dados do usuário são sanitizados via html.escape para segurança.
    """
    if not user_email or "@" not in user_email:
        logger.warning(f"E-mail inválido ou não informado para o usuário {user_name} ({user_email})")
        return False

    safe_user_name = html.escape(str(user_name or "Colaborador"))
    safe_description = html.escape(str(description or ""))
    safe_rejection_reason = html.escape(str(rejection_reason or "Não informado"))
    safe_reviewer_name = html.escape(str(reviewer_name or "Avaliador"))

    subject = f"[Reembolso] Despesa #{expense_id} foi Reprovada"

    html_content = f"""<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; background-color: #f8fafc; margin: 0; padding: 20px; }}
    .container {{ max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }}
    .header {{ background: #dc2626; color: #ffffff; padding: 24px; text-align: center; }}
    .header h2 {{ margin: 0; font-size: 20px; font-weight: 700; }}
    .content {{ padding: 24px; }}
    .info-box {{ background: #fef2f2; border-left: 4px solid #ef4444; padding: 14px 16px; border-radius: 4px; margin: 18px 0; }}
    .detail-table {{ width: 100%; border-collapse: collapse; margin-top: 16px; }}
    .detail-table td {{ padding: 8px 0; border-bottom: 1px solid #f1f5f9; font-size: 14px; }}
    .detail-label {{ color: #64748b; font-weight: 600; width: 140px; }}
    .detail-value {{ color: #0f172a; font-weight: 500; }}
    .footer {{ background: #f8fafc; padding: 16px 24px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0; }}
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>Despesa Reprovada</h2>
    </div>
    <div class="content">
      <p>Olá, <strong>{safe_user_name}</strong>,</p>
      <p>Informamos que a sua solicitação de reembolso abaixo foi reprovada na etapa de avaliação:</p>
      
      <div class="info-box">
        <strong style="color: #991b1b;">Motivo da Reprovação:</strong><br>
        <span style="color: #b91c1c; font-size: 14px; margin-top: 4px; display: inline-block;">{safe_rejection_reason}</span>
      </div>

      <table class="detail-table">
        <tr>
          <td class="detail-label">ID da Despesa:</td>
          <td class="detail-value">#{expense_id}</td>
        </tr>
        <tr>
          <td class="detail-label">Descrição:</td>
          <td class="detail-value">{safe_description}</td>
        </tr>
        <tr>
          <td class="detail-label">Valor:</td>
          <td class="detail-value">R$ {amount:.2f}</td>
        </tr>
        <tr>
          <td class="detail-label">Avaliador:</td>
          <td class="detail-value">{safe_reviewer_name}</td>
        </tr>
      </table>

      <p style="margin-top: 20px; font-size: 14px; line-height: 1.5; color: #475569;">
        Você pode acessar o sistema de Reembolsos a qualquer momento para editar e corrigir as informações necessárias. Ao corrigir a despesa, ela será automaticamente reenviada para o fluxo de aprovação.
      </p>
    </div>
    <div class="footer">
      Sistema de Gestão de Reembolsos &bull; E-mail automático, por favor não responda.
    </div>
  </div>
</body>
</html>"""

    text_content = (
        f"Olá {user_name},\n\n"
        f"Sua despesa #{expense_id} ({description}) no valor de R$ {amount:.2f} foi reprovada.\n\n"
        f"Motivo: {rejection_reason}\n"
        f"Avaliador: {reviewer_name}\n\n"
        f"Acesse o sistema para efetuar a correção e reenvio."
    )

    return send_email(
        subject=subject,
        html_content=html_content,
        text_content=text_content,
        to_recipients=[user_email]
    )


def _resolve_pdf_path(pdf_path: str) -> str | None:
    if not pdf_path:
        return None
    for p in (pdf_path, os.path.join("/tmp", pdf_path.lstrip("/")), os.path.join("/tmp/exports", os.path.basename(pdf_path))):
        if p and os.path.isfile(p):
            return p
    return None


def _pdf_attachment_name(report_name: str, used: set) -> str:
    safe_name = "".join(c for c in (report_name or "Relatorio") if c.isalnum() or c in (" ", "-", "_", ".")).strip() or "Relatorio"
    if safe_name.lower().endswith(".pdf"):
        safe_name = safe_name[:-4]
    candidate = f"{safe_name}.pdf"
    n = 2
    while candidate.lower() in used:
        candidate = f"{safe_name} ({n}).pdf"
        n += 1
    used.add(candidate.lower())
    return candidate


def send_report_email(
    user_name: str,
    user_email: str,
    report_name: str = None,
    pdf_path: str = None,
    payment_info_text: str = "O pagamento será realizado em breve.",
    custom_subject: str = None,
    custom_body: str = None,
    reports: list[dict] = None
) -> bool:
    """
    Envia relatório(s) de reembolso por e-mail com os PDFs anexados.
    - Um relatório: informe report_name e pdf_path.
    - Vários relatórios do mesmo colaborador (ex.: Parceria Avaré separada) num só e-mail:
      informe reports=[{"name": ..., "pdf_path": ...}, ...].
    - Anexos até 3 MB (somados) vão direto no sendMail; acima disso, rascunho + Upload Session do Graph.
    - Todos os campos dinâmicos são sanitizados com html.escape.
    """
    if not user_email or "@" not in user_email:
        logger.warning(f"E-mail inválido ou não informado para {user_name} ({user_email})")
        return False

    if not reports:
        reports = [{"name": report_name, "pdf_path": pdf_path}]
    report_names = [str(r.get("name") or "Relatório") for r in reports]
    joined_names = ", ".join(report_names)

    safe_user_name = html.escape(str(user_name or ""))
    safe_payment_info = html.escape(str(payment_info_text or ""))

    subject = custom_subject or f"Reembolso ({joined_names})"
    intro = (
        "Segue relatório de reembolso de despesas para sua conferência."
        if len(reports) == 1 else
        f"Seguem {len(reports)} relatórios de reembolso de despesas para sua conferência."
    )

    if custom_body:
        text_content = custom_body
        escaped_lines = [html.escape(line) for line in custom_body.replace("\r\n", "\n").split("\n")]
        formatted_body_html = "<br>".join(escaped_lines)
    else:
        text_content = (
            f"Olá {user_name},\n\n"
            f"{intro}\n"
            f"{payment_info_text}\n\n"
            f"Nos avise qualquer divergência.\n\n"
            f"Atenciosamente,\n"
            f"Moura Leite Loteamentos"
        )
        formatted_body_html = (
            f"Olá {safe_user_name},<br><br>"
            f"{html.escape(intro)}<br>"
            f"{safe_payment_info}<br><br>"
            f"Nos avise qualquer divergência.<br><br>"
            f"Atenciosamente,<br>"
            f"Moura Leite Loteamentos"
        )

    # Leitura e empacotamento dos PDFs
    attachments = []
    used_names: set = set()
    for rep in reports:
        actual_pdf = _resolve_pdf_path(rep.get("pdf_path"))
        if not actual_pdf:
            if rep.get("pdf_path"):
                logger.warning(f"PDF do relatório '{rep.get('name')}' não encontrado: {rep.get('pdf_path')}")
            continue
        try:
            with open(actual_pdf, "rb") as f:
                pdf_bytes = f.read()
            pdf_size = len(pdf_bytes)
            attachments.append({
                "@odata.type": "#microsoft.graph.fileAttachment",
                "name": _pdf_attachment_name(str(rep.get("name") or "Relatorio"), used_names),
                "contentType": "application/pdf",
                "contentBytes": base64.b64encode(pdf_bytes).decode("utf-8") if pdf_size <= 3 * 1024 * 1024 else "",
                "raw_bytes": pdf_bytes,
                "size": pdf_size
            })
        except Exception as e:
            logger.error(f"Erro ao processar anexo PDF '{actual_pdf}': {e}")

    badge_names = [a["name"] for a in attachments] or [f"{n}.pdf" for n in report_names]
    if len(badge_names) == 1:
        badge_html = f"📎 Arquivo PDF anexado: <strong>{html.escape(badge_names[0])}</strong>"
    else:
        items = "".join(f"<li><strong>{html.escape(n)}</strong></li>" for n in badge_names)
        badge_html = f"📎 Arquivos PDF anexados ({len(badge_names)}):<ul style=\"margin:6px 0 0 18px;padding:0;\">{items}</ul>"

    html_content = f"""<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; background-color: #f8fafc; margin: 0; padding: 20px; }}
    .container {{ max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }}
    .header {{ background: #15803D; color: #ffffff; padding: 22px; text-align: center; }}
    .header h2 {{ margin: 0; font-size: 20px; font-weight: 700; }}
    .content {{ padding: 24px; font-size: 14px; line-height: 1.6; color: #334155; }}
    .attachment-badge {{ display: inline-block; background: #f1f5f9; padding: 8px 12px; border-radius: 6px; font-size: 13px; color: #475569; margin: 10px 0; font-weight: 500; }}
    .footer {{ background: #f8fafc; padding: 16px 24px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0; }}
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>Relatório de Reembolso de Despesas</h2>
    </div>
    <div class="content">
      <div style="font-size: 14px; line-height: 1.6; color: #334155; margin-bottom: 16px;">
        {formatted_body_html}
      </div>

      <div class="attachment-badge">
        {badge_html}
      </div>
    </div>
    <div class="footer">
      Moura Leite Loteamentos &bull; Sistema de Gestão de Reembolsos
    </div>
  </div>
</body>
</html>"""

    return send_email(
        subject=subject,
        html_content=html_content,
        text_content=text_content,
        to_recipients=[user_email],
        attachments=attachments
    )


def send_closing_dates_email(
    user_name: str,
    user_email: str,
    closing_date_str: str,
    month_year_str: str,
    custom_subject: str = None,
    custom_body: str = None
) -> bool:
    """
    Envia e-mail com lembrete de data de fechamento/corte de despesas.
    Todos os campos dinâmicos são sanitizados com html.escape.
    """
    if not user_email or "@" not in user_email:
        logger.warning(f"E-mail inválido ou não informado para {user_name} ({user_email})")
        return False

    safe_user_name = html.escape(str(user_name or ""))
    safe_closing_date = html.escape(str(closing_date_str or ""))

    subject = custom_subject or f"[Reembolso] Lembrete: Data de Fechamento de Despesas - {month_year_str}"

    if custom_body:
        text_content = custom_body
        escaped_lines = [html.escape(line) for line in custom_body.replace("\r\n", "\n").split("\n")]
        formatted_body_html = "<br>".join(escaped_lines)
    else:
        text_content = (
            f"Olá {user_name},\n\n"
            f"Lembramos que a data limite para lançamento e envio de todas as despesas de reembolso referentes ao período é {closing_date_str}.\n\n"
            f"Por favor, certifique-se de cadastrar e submeter todos os seus comprovantes no sistema até esta data para inclusão no próximo lote de aprovação e pagamento.\n\n"
            f"Nos avise qualquer dúvida ou divergência.\n\n"
            f"Atenciosamente,\n"
            f"Moura Leite Loteamentos"
        )
        formatted_body_html = (
            f"Olá {safe_user_name},<br><br>"
            f"Lembramos que a data limite para lançamento e envio de todas as despesas de reembolso referentes ao período é <strong>{safe_closing_date}</strong>.<br><br>"
            f"Por favor, certifique-se de cadastrar e submeter todos os seus comprovantes no sistema até esta data para inclusão no próximo lote de aprovação e pagamento.<br><br>"
            f"Nos avise qualquer dúvida ou divergência.<br><br>"
            f"Atenciosamente,<br>"
            f"Moura Leite Loteamentos"
        )

    html_content = f"""<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; background-color: #f8fafc; margin: 0; padding: 20px; }}
    .container {{ max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }}
    .header {{ background: #15803D; color: #ffffff; padding: 22px; text-align: center; }}
    .header h2 {{ margin: 0; font-size: 20px; font-weight: 700; }}
    .content {{ padding: 24px; font-size: 14px; line-height: 1.6; color: #334155; }}
    .footer {{ background: #f8fafc; padding: 16px 24px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0; }}
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>Lembrete: Fechamento de Despesas</h2>
    </div>
    <div class="content">
      <div style="font-size: 14px; line-height: 1.6; color: #334155; margin-bottom: 16px;">
        {formatted_body_html}
      </div>
    </div>
    <div class="footer">
      Moura Leite Loteamentos &bull; Sistema de Gestão de Reembolsos
    </div>
  </div>
</body>
</html>"""

    return send_email(
        subject=subject,
        html_content=html_content,
        text_content=text_content,
        to_recipients=[user_email]
    )
