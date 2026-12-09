import os
import mimetypes
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse, Response, RedirectResponse
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import inspect, text
from database import engine, Base, SessionLocal, IS_SQLITE
import models
import storage
from routers import auth, dashboard, expenses, exports, admin, sienge, users, maps, push, cron
from seed import run_seed

# Tipos compatíveis entre SQLite e Postgres
_DT = "DATETIME" if IS_SQLITE else "TIMESTAMP"
_BOOL_FALSE = "BOOLEAN DEFAULT 0" if IS_SQLITE else "BOOLEAN DEFAULT FALSE"

# Auto-migration: (tabela, coluna, definição SQL)
_MIGRATIONS = [
    ("categories", "sienge_apportionment_id", "VARCHAR(100)"),

    ("expenses", "edited_after_approval", _BOOL_FALSE),
    ("expenses", "is_corrected", _BOOL_FALSE),
    ("expenses", "rejected_by", "INTEGER REFERENCES users(id)"),
    ("expenses", "rejected_at", _DT),
    ("expenses", "edit_history", "TEXT"),
    ("expenses", "finalized_by", "INTEGER REFERENCES users(id)"),
    ("expenses", "finalized_at", _DT),
    ("expenses", "paid_by", "INTEGER REFERENCES users(id)"),
    ("expenses", "paid_at", _DT),
    ("expenses", "export_id", "INTEGER REFERENCES exports(id)"),
    ("expenses", "email_sent", _BOOL_FALSE),
    ("expenses", "sienge_title", "VARCHAR(100)"),
    ("expenses", "sienge_sent_at", _DT),
    ("expenses", "sienge_sent_by", "INTEGER REFERENCES users(id)"),
    ("expenses", "created_by_admin_id", "INTEGER REFERENCES users(id)"),
    ("expenses", "created_by_admin_name", "VARCHAR(200)"),
    ("expenses", "approved_by_admin_id", "INTEGER REFERENCES users(id)"),
    ("expenses", "approved_by_admin_name", "VARCHAR(200)"),
    ("expenses", "rejected_by_admin_id", "INTEGER REFERENCES users(id)"),
    ("expenses", "rejected_by_admin_name", "VARCHAR(200)"),
    ("expenses", "finalized_by_admin_id", "INTEGER REFERENCES users(id)"),
    ("expenses", "finalized_by_admin_name", "VARCHAR(200)"),
    ("expenses", "paid_by_admin_id", "INTEGER REFERENCES users(id)"),
    ("expenses", "paid_by_admin_name", "VARCHAR(200)"),
    ("expenses", "receipt_cnpj", "VARCHAR(20)"),
    ("expenses", "receipt_access_key", "VARCHAR(50)"),
    ("expenses", "receipt_time", "VARCHAR(20)"),
    ("expenses", "has_alcohol", _BOOL_FALSE),
    ("expenses", "is_duplicate", _BOOL_FALSE),
    ("expenses", "audit_alerts", "TEXT"),

    ("exports", "target_user_id", "INTEGER REFERENCES users(id)"),
    ("exports", "expense_user_ids", "TEXT"),
    ("exports", "expense_ids", "TEXT"),
    ("exports", "email_sent", _BOOL_FALSE),
    ("exports", "email_sent_at", _DT),

    ("users", "approver_rules", "TEXT"),

    ("cost_centers", "company_id", "INTEGER REFERENCES companies(id)"),

    ("payment_schedules", "approval_date", "DATE"),
    ("payment_schedules", "closing_date", "DATE"),

    ("category_override_rules", "category_ids", "TEXT"),
    ("category_override_rules", "cost_center_ids", "TEXT"),

    ("mileage_rates", "applicable_functions", "TEXT"),

    ("user_saved_addresses", "toll_items", "TEXT"),
    ("user_saved_addresses", "toll_total", "FLOAT"),
]


_MIGRATIONS_APPLIED = False


def run_auto_migrations(force: bool = False):
    global _MIGRATIONS_APPLIED
    if _MIGRATIONS_APPLIED and not force:
        return

    # Em ambiente Vercel (serverless lambda), o banco de produção já possui o schema inicializado.
    # Evita executar dezenas de queries DDL bloqueantes (ALTER TABLE, DROP/ADD CONSTRAINT) a cada cold start,
    # reduzindo o tempo de inicialização de ~8s para milissegundos.
    if IS_VERCEL and not force and os.environ.get("FORCE_MIGRATIONS") != "1":
        try:
            with engine.begin() as conn:
                chk = conn.execute(text("SELECT 1 FROM users LIMIT 1;"))
                if chk.fetchone() is not None:
                    # Executa rapidamente DDL essencial com IF NOT EXISTS para colunas críticas
                    if not IS_SQLITE:
                        conn.execute(text("""
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS target_user_id INTEGER REFERENCES users(id);
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS expense_user_ids TEXT;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS expense_ids TEXT;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS email_sent BOOLEAN DEFAULT FALSE;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMP;
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS export_id INTEGER REFERENCES exports(id);
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS finalized_by INTEGER REFERENCES users(id);
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMP;
                            CREATE TABLE IF NOT EXISTS user_saved_addresses (
                                id SERIAL PRIMARY KEY,
                                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                                address TEXT NOT NULL,
                                label VARCHAR(100),
                                is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
                                toll_items TEXT,
                                toll_total DOUBLE PRECISION,
                                last_used_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                            );
                            ALTER TABLE user_saved_addresses ADD COLUMN IF NOT EXISTS toll_items TEXT;
                            ALTER TABLE user_saved_addresses ADD COLUMN IF NOT EXISTS toll_total DOUBLE PRECISION;
                            CREATE TABLE IF NOT EXISTS notification_reads (
                                user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                                seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                            );
                        """))
                    _MIGRATIONS_APPLIED = True
                    return
        except Exception as e:
            print(f"[migration] fast migration error on Vercel: {e}")

    _MIGRATIONS_APPLIED = True
    # Garante a criação de todas as tabelas mapeadas no SQLAlchemy (ex: user_saved_addresses)
    try:
        Base.metadata.create_all(bind=engine)
    except Exception as e:
        print(f"[migration] Base.metadata.create_all: {e}")

    # Criação explícita da tabela user_saved_addresses se necessário
    try:
        with engine.begin() as conn:
            if IS_SQLITE:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS user_saved_addresses (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        address TEXT NOT NULL,
                        label VARCHAR(100),
                        is_favorite BOOLEAN NOT NULL DEFAULT 0,
                        toll_items TEXT,
                        toll_total REAL,
                        last_used_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS user_saved_addresses (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        address TEXT NOT NULL,
                        label VARCHAR(100),
                        is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
                        toll_items TEXT,
                        toll_total DOUBLE PRECISION,
                        last_used_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS ix_user_saved_addresses_user_id ON user_saved_addresses(user_id);
                    CREATE INDEX IF NOT EXISTS ix_user_saved_addresses_id ON user_saved_addresses(id);
                """))
    except Exception as e:
        print(f"[migration] user_saved_addresses table init: {e}")

    # Criação explícita da tabela push_subscriptions se necessário
    try:
        with engine.begin() as conn:
            if IS_SQLITE:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS push_subscriptions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        endpoint TEXT NOT NULL UNIQUE,
                        p256dh TEXT NOT NULL,
                        auth TEXT NOT NULL,
                        user_agent VARCHAR(500),
                        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS push_subscriptions (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        endpoint TEXT NOT NULL UNIQUE,
                        p256dh TEXT NOT NULL,
                        auth TEXT NOT NULL,
                        user_agent VARCHAR(500),
                        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS ix_push_subscriptions_user_id ON push_subscriptions(user_id);
                    CREATE INDEX IF NOT EXISTS ix_push_subscriptions_endpoint ON push_subscriptions(endpoint);
                """))
    except Exception as e:
        print(f"[migration] push_subscriptions table init: {e}")

    # Migrações adicionais de tipo e constraints no Postgres
    if not IS_SQLITE:
        try:
            with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
                conn.execute(text("ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'financeiro';"))
                conn.execute(text("ALTER TYPE expensestatus ADD VALUE IF NOT EXISTS 'aguardando_finalizacao';"))
        except Exception as e:
            print(f"[migration] alter type userrole/expensestatus: {e}")

    # Atualiza despesas com status 'aprovado' para 'aguardando_finalizacao'
    try:
        with engine.begin() as conn:
            conn.execute(text("UPDATE expenses SET status = 'aguardando_finalizacao' WHERE status = 'aprovado'"))
    except Exception as e:
        print(f"[migration] update aprovado status: {e}")

    insp = inspect(engine)
    existing_tables = set(insp.get_table_names())
    cache = {}
    for table, column, ddl in _MIGRATIONS:
        if table not in existing_tables:
            continue
        if table not in cache:
            cache[table] = {c["name"] for c in insp.get_columns(table)}
        if column in cache[table]:
            continue
        try:
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
            cache[table].add(column)
        except Exception as e:
            print(f"[migration] {table}.{column}: {e}")

    if not IS_SQLITE:
        try:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE users ALTER COLUMN payment_method TYPE VARCHAR(50);"))
        except Exception as e:
            print(f"[migration] users.payment_method: {e}")
        try:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_cost_center_id_fkey;"))
        except Exception as e:
            print(f"[migration] drop users_cost_center_id_fkey: {e}")
        try:
            with engine.begin() as conn:
                conn.execute(text("""
                    ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_export_id_fkey;
                    ALTER TABLE expenses ADD CONSTRAINT expenses_export_id_fkey FOREIGN KEY (export_id) REFERENCES exports(id) ON DELETE SET NULL;
                """))
        except Exception as e:
            print(f"[migration] expenses_export_id_fkey ON DELETE SET NULL: {e}")

        # Migrações para permitir exclusão limpa de usuários sem violação de Foreign Key
        user_fk_defs = [
            ("audit_logs", "admin_id", "users", "id", "SET NULL", True),
            ("exports", "target_user_id", "users", "id", "SET NULL", True),
            ("exports", "created_by", "users", "id", "SET NULL", False),
            ("payment_schedules", "created_by", "users", "id", "SET NULL", False),
            ("expenses", "user_id", "users", "id", "CASCADE", True),
            ("expenses", "approved_by", "users", "id", "SET NULL", True),
            ("expenses", "rejected_by", "users", "id", "SET NULL", True),
            ("expenses", "finalized_by", "users", "id", "SET NULL", True),
            ("expenses", "paid_by", "users", "id", "SET NULL", True),
            ("expenses", "sienge_sent_by", "users", "id", "SET NULL", True),
            ("expenses", "created_by_admin_id", "users", "id", "SET NULL", True),
            ("expenses", "approved_by_admin_id", "users", "id", "SET NULL", True),
            ("expenses", "rejected_by_admin_id", "users", "id", "SET NULL", True),
            ("expenses", "finalized_by_admin_id", "users", "id", "SET NULL", True),
            ("expenses", "paid_by_admin_id", "users", "id", "SET NULL", True),
        ]
        for tbl, col, ref_tbl, ref_col, action, was_nullable in user_fk_defs:
            try:
                cname = f"{tbl}_{col}_fkey"
                with engine.begin() as conn:
                    if not was_nullable:
                        conn.execute(text(f"ALTER TABLE {tbl} ALTER COLUMN {col} DROP NOT NULL;"))
                    conn.execute(text(f"ALTER TABLE {tbl} DROP CONSTRAINT IF EXISTS {cname};"))
                    conn.execute(text(f"ALTER TABLE {tbl} ADD CONSTRAINT {cname} FOREIGN KEY ({col}) REFERENCES {ref_tbl}({ref_col}) ON DELETE {action};"))
            except Exception as e:
                print(f"[migration] fk {tbl}.{col}: {e}")

        try:
            with engine.begin() as conn:
                conn.execute(text("""
                    UPDATE users
                    SET role = 'financeiro'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%financ%'
                    ) AND role::text != 'financeiro';
                """))
                conn.execute(text("""
                    UPDATE users
                    SET role = 'admin'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%admin%'
                    ) AND role::text != 'admin';
                """))
                conn.execute(text("""
                    UPDATE users
                    SET role = 'aprovador'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%aprov%'
                    ) AND role::text != 'aprovador';
                """))
        except Exception as e:
            print(f"[migration] sync user roles postgres: {e}")
    else:
        try:
            with engine.begin() as conn:
                conn.execute(text("""
                    UPDATE users
                    SET role = 'financeiro'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%financ%'
                    ) AND role != 'financeiro';
                """))
                conn.execute(text("""
                    UPDATE users
                    SET role = 'admin'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%admin%'
                    ) AND role != 'admin';
                """))
                conn.execute(text("""
                    UPDATE users
                    SET role = 'aprovador'
                    WHERE job_role_id IN (
                        SELECT id FROM job_roles WHERE LOWER(name) LIKE '%aprov%'
                    ) AND role != 'aprovador';
                """))
        except Exception as e:
            print(f"[migration] sync user roles sqlite: {e}")

    # Remove centros de custo que não existem / foram descontinuados
    try:
        with engine.begin() as conn:
            conn.execute(text("DELETE FROM cost_centers WHERE code = '70131' OR (code = '70131' AND LOWER(name) LIKE '%vendas%');"))
            conn.execute(text("UPDATE cost_centers SET active = true WHERE code = '14703';"))
    except Exception as e:
        print(f"[migration] cost_center cleanup: {e}")



IS_VERCEL = bool(os.environ.get("VERCEL"))


@asynccontextmanager
async def lifespan(app: FastAPI):
    # No Vercel (serverless lambda), o filesystem é somente leitura exceto /tmp.
    # Supabase (Postgres + Storage) é a fonte de verdade persistente.
    if IS_VERCEL:
        try:
            os.makedirs("/tmp/uploads", exist_ok=True)
            os.makedirs("/tmp/exports", exist_ok=True)
        except Exception:
            pass
        try:
            storage.ensure_bucket()
            storage.sync_up_async()
        except Exception:
            pass
        try:
            run_auto_migrations()
        except Exception as e:
            print(f"[migration] erro no Vercel: {e}")
        yield
        return

    # Em ambiente com disco (Local / Render):
    storage.ensure_bucket()
    storage.download_all()
    # Cria tabelas e popula dados iniciais
    Base.metadata.create_all(bind=engine)
    run_seed()
    os.makedirs("uploads", exist_ok=True)
    os.makedirs("exports", exist_ok=True)
    try:
        run_auto_migrations()
    except Exception as e:
        print(f"[migration] erro: {e}")

    try:
        db = SessionLocal()
        sienge.sync_companies(db)
        sienge.sync_cost_centers(db)
        db.close()
    except Exception:
        pass
    storage.sync_up()
    yield

app = FastAPI(
    title="Sistema de Reembolsos Moura Leite",
    description="Gestão completa de reembolsos corporativos",
    version="2.0.0",
    lifespan=lifespan,
    docs_url="/api/docs",
    redoc_url="/api/redoc",
    openapi_url="/api/openapi.json",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def sync_files_after_write(request: Request, call_next):
    """Após requisições que alteram dados, espelha uploads/exports no Supabase."""
    response = await call_next(request)
    if storage.enabled() and request.method in ("POST", "PUT", "PATCH", "DELETE"):
        storage.sync_up_async()
    return response


# Routers
app.include_router(auth.router)
app.include_router(dashboard.router)
app.include_router(expenses.router)
app.include_router(exports.router)
app.include_router(admin.router)
app.include_router(sienge.router)
app.include_router(users.router)
app.include_router(maps.router)
app.include_router(push.router)
app.include_router(cron.router)

# Static files
app.mount("/static", StaticFiles(directory="static"), name="static")

import urllib.parse  # noqa: E402


@app.get("/uploads/{file_path:path}", include_in_schema=False)
async def serve_upload(file_path: str):
    clean_name = urllib.parse.unquote(file_path).lstrip("/")
    raw_name = file_path.lstrip("/")

    # 1. Checa em static/docs (documentos públicos como políticas de reembolso)
    for candidate in (raw_name, clean_name):
        doc_path = os.path.join("static", "docs", os.path.basename(candidate))
        if os.path.isfile(doc_path):
            return FileResponse(doc_path)

    # 2. Checa em /tmp/uploads (disco de escrita no Vercel)
    for candidate in (raw_name, clean_name):
        tmp_path = os.path.join("/tmp/uploads", candidate)
        if os.path.isfile(tmp_path):
            return FileResponse(tmp_path)

    # 3. Checa em uploads/ (arquivos locais)
    for candidate in (raw_name, clean_name):
        local_path = os.path.join("uploads", candidate)
        if os.path.isfile(local_path):
            return FileResponse(local_path)

    # 4. Busca no Supabase Storage
    if storage.enabled():
        for candidate in (clean_name, raw_name):
            remote_path = f"uploads/{candidate}"
            data = storage.download_bytes(remote_path)
            if data is not None:
                # Salva em /tmp/uploads para cache local rápido
                tmp_path = os.path.join("/tmp/uploads", candidate)
                try:
                    os.makedirs(os.path.dirname(tmp_path), exist_ok=True)
                    with open(tmp_path, "wb") as f:
                        f.write(data)
                    return FileResponse(tmp_path)
                except Exception:
                    pass
                ctype = mimetypes.guess_type(candidate)[0] or ("application/pdf" if candidate.lower().endswith(".pdf") else "application/octet-stream")
                fname = os.path.basename(candidate)
                return Response(
                    content=data,
                    media_type=ctype,
                    headers={"Content-Disposition": f'inline; filename="{fname}"'}
                )

    return JSONResponse({"detail": "Não encontrado"}, status_code=404)


@app.get("/exports/{file_path:path}", include_in_schema=False)
async def serve_export(file_path: str, request: Request):
    clean_name = urllib.parse.unquote(file_path).lstrip("/")
    raw_name = file_path.lstrip("/")

    # Se for uma chamada no formato exports/{id}/download ou exports/{id}
    parts = clean_name.split("/")
    if len(parts) >= 1 and parts[0].isdigit():
        export_id = int(parts[0])
        qs = request.url.query
        redirect_url = f"/api/exports/{export_id}/download" + (f"?{qs}" if qs else "")
        return RedirectResponse(redirect_url)

    # 1. Checa em /tmp/exports
    for candidate in (raw_name, clean_name):
        tmp_path = os.path.join("/tmp/exports", candidate)
        if os.path.isfile(tmp_path):
            return FileResponse(tmp_path)

    # 2. Checa em exports/
    for candidate in (raw_name, clean_name):
        local_path = os.path.join("exports", candidate)
        if os.path.isfile(local_path):
            return FileResponse(local_path)

    # 3. Supabase Storage
    if storage.enabled():
        for candidate in (clean_name, raw_name):
            remote_path = f"exports/{candidate}"
            data = storage.download_bytes(remote_path)
            if data is not None:
                tmp_path = os.path.join("/tmp/exports", candidate)
                try:
                    os.makedirs(os.path.dirname(tmp_path), exist_ok=True)
                    with open(tmp_path, "wb") as f:
                        f.write(data)
                    return FileResponse(tmp_path)
                except Exception:
                    pass
                ctype = mimetypes.guess_type(candidate)[0] or ("application/pdf" if candidate.lower().endswith(".pdf") else "application/octet-stream")
                fname = os.path.basename(candidate)
                return Response(
                    content=data,
                    media_type=ctype,
                    headers={"Content-Disposition": f'inline; filename="{fname}"'}
                )

    return JSONResponse({"detail": "Não encontrado"}, status_code=404)


@app.get("/sw.js", include_in_schema=False)
async def serve_sw():
    sw_path = "sw.js" if os.path.exists("sw.js") else "static/sw.js"
    if os.path.exists(sw_path):
        return FileResponse(
            sw_path,
            media_type="application/javascript",
            headers={"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache"},
        )
    return JSONResponse({"detail": "Not Found"}, status_code=404)


@app.get("/", include_in_schema=False)
@app.get("/{full_path:path}", include_in_schema=False)
async def serve_spa(request: Request, full_path: str = ""):
    """Serve o SPA para qualquer rota não-API."""
    norm_path = full_path.replace("\\", "/")
    if norm_path.startswith("api/") or norm_path.startswith("static/") or norm_path.startswith("uploads/") or norm_path.startswith("exports/"):
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    index_path = "index.html" if os.path.exists("index.html") else "static/index.html"
    if os.path.exists(index_path):
        return FileResponse(index_path, headers={"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache"})
    return JSONResponse({"detail": "Frontend não encontrado"}, status_code=404)


class AsgiPathRewrite:
    """
    Restaura o caminho de endpoints do FastAPI reescritos pela Vercel através de __path.
    Funciona antes do roteamento do Starlette/FastAPI ser executado.
    """
    def __init__(self, asgi_app):
        self.asgi_app = asgi_app

    async def __call__(self, scope, receive, send):
        if scope.get("type") in ("http", "websocket"):
            qs_bytes = scope.get("query_string", b"")
            qs = qs_bytes.decode("utf-8", errors="ignore")
            if "__path=" in qs:
                params = urllib.parse.parse_qs(qs)
                if "__path" in params:
                    raw_val = params.pop("__path")[0].lstrip("/")
                    if raw_val.startswith("api/"):
                        new_p = "/" + raw_val
                    elif raw_val.startswith("uploads/"):
                        new_p = "/" + raw_val
                    elif raw_val.startswith("exports/"):
                        parts = raw_val.split("/")
                        if len(parts) >= 2 and (parts[1].isdigit() or parts[1] in ("bulk-send-emails",)):
                            new_p = "/api/" + raw_val
                        else:
                            new_p = "/" + raw_val
                    else:
                        new_p = "/api/" + raw_val
                    scope["path"] = new_p
                    scope["raw_path"] = new_p.encode("utf-8")
                    clean_qs = urllib.parse.urlencode([(k, v) for k, vs in params.items() for v in vs])
                    scope["query_string"] = clean_qs.encode("ascii")
        await self.asgi_app(scope, receive, send)


app = AsgiPathRewrite(app)
