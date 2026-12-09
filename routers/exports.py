import os
import re
import json
import time
import urllib.parse
import unicodedata
from typing import Optional
from datetime import date
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from sqlalchemy.orm import Session, joinedload
from database import get_db
import models, schemas, auth
import storage
from pdf_generator import generate_export_pdf
from email_service import send_report_email

router = APIRouter(prefix="/api/exports", tags=["exports"])


def is_parceria_avare_cc(cost_center, db=None, cc_id=None) -> bool:
    target_codes = ('13901', '14001')
    if cost_center:
        code = str(getattr(cost_center, 'code', '') or '').strip()
        name = str(getattr(cost_center, 'name', '') or '').upper()
        for target in target_codes:
            if target in code or target in name:
                return True
    if cc_id and db:
        try:
            cc_row = db.query(models.CostCenter).filter(models.CostCenter.id == cc_id).first()
            if cc_row:
                code = str(getattr(cc_row, 'code', '') or '').strip()
                name = str(getattr(cc_row, 'name', '') or '').upper()
                for target in target_codes:
                    if target in code or target in name:
                        return True
        except Exception:
            pass
    return False


def is_moura_leite_comp(comp) -> bool:
    if not comp:
        return True  # Empresa padrão é Moura Leite
    code = str(getattr(comp, 'code', '') or '').strip()
    name = str(getattr(comp, 'name', '') or '').upper()
    comp_id = getattr(comp, 'id', None)
    return comp_id == 1 or code in ('1', '01', '001') or 'MOURA LEITE' in name

IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))
EXPORT_DIR = "/tmp/exports" if (IS_VERCEL or not os.path.exists("exports")) else "exports"
try:
    os.makedirs(EXPORT_DIR, exist_ok=True)
except Exception:
    EXPORT_DIR = "/tmp/exports"
    os.makedirs(EXPORT_DIR, exist_ok=True)


def _make_disposition_header(raw_filename: str, inline: bool = True) -> tuple[str, str]:
    if not str(raw_filename).lower().endswith(".pdf"):
        raw_filename = f"{raw_filename}.pdf"
    nfkd = unicodedata.normalize('NFKD', str(raw_filename))
    ascii_name = "".join([c for c in nfkd if not unicodedata.combining(c)])
    ascii_clean = "".join(c for c in ascii_name if c.isalnum() or c in (" ", "-", "_", ".")).strip() or "relatorio.pdf"
    encoded_name = urllib.parse.quote(str(raw_filename))
    disp_type = "inline" if inline else "attachment"
    header_val = f'{disp_type}; filename="{ascii_clean}"; filename*=UTF-8\'\'{encoded_name}'
    return ascii_clean, header_val


@router.get("")
def list_exports(
    scope: Optional[str] = Query(None),
    skip: int = 0,
    limit: int = 50,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    q = db.query(models.Export)

    # Controle de acesso e escopo:
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro, models.UserRole.aprovador]:
        # Usuário comum: vê relatórios gerados por ele OU contendo suas despesas
        uid_str = f"%{current_user.id}%"
        q = q.filter(
            (models.Export.created_by == current_user.id) |
            (models.Export.target_user_id == current_user.id) |
            (models.Export.expense_user_ids.like(uid_str))
        )
    elif scope in ["personal", "pessoal"]:
        q = q.filter(
            (models.Export.target_user_id == current_user.id) |
            ((models.Export.target_user_id.is_(None)) & (models.Export.created_by == current_user.id))
        )
    elif scope in ["team", "time"]:
        q = q.filter(
            (models.Export.target_user_id != current_user.id) |
            ((models.Export.target_user_id.is_(None)) & (models.Export.created_by != current_user.id))
        )

    q = q.order_by(models.Export.created_at.desc())
    total = q.count()
    exports = q.offset(skip).limit(limit).all()
    return {
        "total": total,
        "items": [_export_dict(e) for e in exports]
    }


@router.post("", status_code=201)
def create_export(
    body: schemas.ExportCreate,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro]:
        raise HTTPException(403, "Apenas administradores e financeiro podem executar relatórios.")

    try:
            # Busca despesas com filtros
        q = db.query(models.Expense).options(
            joinedload(models.Expense.cost_center).joinedload(models.CostCenter.company),
            joinedload(models.Expense.user)
        )
        if body.expense_ids:
            # Validar que apenas despesas finalizadas ou aprovadas/aguardando_finalizacao sejam exportadas
            invalid_exps = db.query(models.Expense).filter(
                models.Expense.id.in_(body.expense_ids),
                models.Expense.status.notin_([
                    models.ExpenseStatus.finalizado,
                    models.ExpenseStatus.aguardando_finalizacao,
                    models.ExpenseStatus.aprovado
                ])
            ).all()
            if invalid_exps:
                invalid_desc = ", ".join(f"#{e.id} ({e.status.value if hasattr(e.status, 'value') else e.status})" for e in invalid_exps)
                raise HTTPException(
                    400,
                    f"Apenas despesas com status Finalizado ou Aprovado (Aguardando Finalização) podem ser exportadas. "
                    f"Despesas não permitidas encontradas: {invalid_desc}."
                )
            q = q.filter(models.Expense.id.in_(body.expense_ids))
        else:
            if body.date_from:
                q = q.filter(models.Expense.expense_date >= body.date_from)
            if body.date_to:
                q = q.filter(models.Expense.expense_date <= body.date_to)
            if body.status_filter:
                statuses = body.status_filter.split(",")
                q = q.filter(models.Expense.status.in_(statuses))
            else:
                q = q.filter(models.Expense.status.in_([models.ExpenseStatus.aprovado, models.ExpenseStatus.aguardando_finalizacao, models.ExpenseStatus.finalizado]))

        sort_key = getattr(body, 'sort_by', None) or 'category'
        if sort_key not in ["date", "cost_center", "category"]:
            sort_key = "category"

        if sort_key == "cost_center":
            q = q.join(models.CostCenter, models.Expense.cost_center_id == models.CostCenter.id, isouter=True)\
                 .order_by(models.CostCenter.code.asc(), models.Expense.expense_date.asc())
        elif sort_key == "category":
            q = q.join(models.Category, models.Expense.category_id == models.Category.id, isouter=True)\
                 .order_by(models.Category.name.asc(), models.Expense.expense_date.asc())
        else:
            q = q.order_by(models.Expense.expense_date.asc(), models.Expense.id.asc())

        expenses = q.all()

        # Alterar automaticamente o status das despesas para finalizado ao executar o relatório
        from datetime import datetime
        now_utc = datetime.utcnow()
        for exp in expenses:
            if exp.status in [models.ExpenseStatus.aguardando_finalizacao, models.ExpenseStatus.aprovado]:
                exp.status = models.ExpenseStatus.finalizado
                if not exp.finalized_at:
                    exp.finalized_at = now_utc
                if not exp.finalized_by:
                    exp.finalized_by = current_user.id

        if not expenses:
            os.makedirs(EXPORT_DIR, exist_ok=True)
            timestamp = int(now_utc.timestamp())
            file_basename = f"exportacao_{timestamp}.pdf"
            abs_filepath = os.path.join(EXPORT_DIR, file_basename)
            rel_filename = f"exports/{file_basename}"
            generate_export_pdf(expenses, body.name, abs_filepath, generator_name=current_user.name, view_mode=sort_key)
            if storage.enabled():
                try:
                    storage.upload_file(rel_filename, abs_filepath)
                except Exception as st_err:
                    print(f"[exports] aviso ao enviar storage: {st_err}")
            export = models.Export(
                name=body.name,
                created_by=current_user.id,
                target_user_id=None,
                expense_user_ids=None,
                export_type="Padrão",
                file_path=rel_filename,
            )
            db.add(export)
            db.commit()
            db.refresh(export)
            res = _export_dict(export)
            res["exports"] = [_export_dict(export)]
            res["count"] = 1
            return res

        # Obter empresa padrão Moura Leite caso algum centro de custo não tenha empresa explicitamente vinculada
        ml_comp = db.query(models.Company).filter(models.Company.code == '1').first()
        if not ml_comp:
            ml_comp = db.query(models.Company).filter(models.Company.name.ilike('%MOURA LEITE DESENVOLVIMENTO%')).first()
        default_comp_name = ml_comp.name if ml_comp else "MOURA LEITE DESENVOLVIMENTO E URBANIZAÇÃO LTDA"

        from collections import OrderedDict
        is_mass = (getattr(body, 'export_mode', None) == "massa")

        # Obter mês atual em português (independente da data da despesa)
        MONTHS_PT = {
            1: "Janeiro", 2: "Fevereiro", 3: "Março", 4: "Abril",
            5: "Maio", 6: "Junho", 7: "Julho", 8: "Agosto",
            9: "Setembro", 10: "Outubro", 11: "Novembro", 12: "Dezembro"
        }
        now_local = datetime.now()
        default_month_str = f"{MONTHS_PT[now_local.month]} de {now_local.year}"

        os.makedirs(EXPORT_DIR, exist_ok=True)
        timestamp = int(now_utc.timestamp())
        created_exports = []

        if is_mass:
            # Extrai o sufixo de mês/ano informado no campo do formulário
            month_year_suffix = default_month_str
            raw_name = (body.name or "").strip()
            if " - " in raw_name:
                parts = raw_name.split(" - ", 1)
                if parts[1].strip():
                    month_year_suffix = parts[1].strip()
            elif raw_name and not any(ph in raw_name for ph in ["[Nome", "Usuário", "{"]):
                month_year_suffix = raw_name

            # Agrupar por usuário e, dentro de cada usuário, por empresa
            # Com separação para Moura Leite: Grupo Parceria Avaré (CC 13901/14001) e Grupo Geral
            user_groups = OrderedDict()
            for exp in expenses:
                uid = exp.user_id or 0
                u = exp.user
                u_name = u.name if u else "Usuário"
                if uid not in user_groups:
                    user_groups[uid] = {
                        "user": u,
                        "user_name": u_name,
                        "companies": OrderedDict()
                    }

                comp = exp.cost_center.company if (exp.cost_center and exp.cost_center.company) else None
                is_ml = is_moura_leite_comp(comp)

                if comp:
                    base_c_key = f"comp_{comp.id}"
                    c_name = comp.name
                else:
                    base_c_key = f"comp_{ml_comp.id}" if ml_comp else "comp_1"
                    c_name = default_comp_name

                # Divisão por empresa e separação explícita de Parceria Avaré (CC 13901/14001)
                is_avare = is_parceria_avare_cc(exp.cost_center, db=db, cc_id=getattr(exp, 'cost_center_id', None))
                if is_avare:
                    c_key = f"{base_c_key}_avare"
                else:
                    c_key = f"{base_c_key}_geral" if is_ml else base_c_key

                if c_key not in user_groups[uid]["companies"]:
                    user_groups[uid]["companies"][c_key] = {
                        "company_name": c_name,
                        "company": comp,
                        "is_avare": is_avare,
                        "expenses": []
                    }
                user_groups[uid]["companies"][c_key]["expenses"].append(exp)

            file_idx = 1
            for uid, u_data in user_groups.items():
                u_name = u_data["user_name"]
                user_comps = u_data["companies"]

                # Nome base do relatório do usuário: Nome do Usuário - Mês e Ano
                base_user_report = f"{u_name} - {month_year_suffix}"

                for c_key, c_data in user_comps.items():
                    g_expenses = c_data["expenses"]
                    g_comp_name = c_data["company_name"]
                    is_avare = c_data.get("is_avare", False)

                    pdf_subtitle = "Parceria Avaré" if is_avare else None

                    # Sempre inclui o nome da empresa e o grupo no relatório para padronização e identificação visual na tela
                    if is_avare:
                        export_record_name = f"{base_user_report} - {g_comp_name} - Parceria Avaré"
                    else:
                        export_record_name = f"{base_user_report} - {g_comp_name}"

                    file_basename = f"exportacao_{timestamp}_{file_idx}.pdf"
                    rel_filename = f"exports/{file_basename}"
                    abs_filepath = os.path.join(EXPORT_DIR, file_basename)
                    file_idx += 1

                    generate_export_pdf(
                        g_expenses,
                        base_user_report,
                        abs_filepath,
                        generator_name=current_user.name,
                        company_name=g_comp_name,
                        view_mode=sort_key,
                        subtitle=pdf_subtitle
                    )

                    if storage.enabled():
                        try:
                            storage.upload_file(rel_filename, abs_filepath)
                        except Exception as st_err:
                            print(f"[exports] aviso ao enviar storage: {st_err}")

                    export = models.Export(
                        name=export_record_name,
                        created_by=current_user.id,
                        target_user_id=uid if uid else None,
                        expense_user_ids=json.dumps([uid]) if uid else None,
                        expense_ids=json.dumps([e.id for e in g_expenses]),
                        export_type="Massa",
                        file_path=rel_filename,
                    )
                    db.add(export)
                    db.commit()
                    db.refresh(export)

                    for exp in g_expenses:
                        exp.export_id = export.id
                    db.commit()

                    created_exports.append(export)
        else:
            # Modo Individual: agrupa por empresa e quebra Parceria Avaré para Moura Leite
            groups = OrderedDict()
            for exp in expenses:
                comp = exp.cost_center.company if (exp.cost_center and exp.cost_center.company) else None
                is_ml = is_moura_leite_comp(comp)

                if comp:
                    base_c_key = f"comp_{comp.id}"
                    c_name = comp.name
                else:
                    base_c_key = f"comp_{ml_comp.id}" if ml_comp else "comp_1"
                    c_name = default_comp_name

                is_avare = is_parceria_avare_cc(exp.cost_center, db=db, cc_id=getattr(exp, 'cost_center_id', None))
                if is_avare:
                    c_key = f"{base_c_key}_avare"
                else:
                    c_key = f"{base_c_key}_geral" if is_ml else base_c_key

                if c_key not in groups:
                    groups[c_key] = {
                        "company_name": c_name,
                        "company": comp,
                        "is_avare": is_avare,
                        "expenses": []
                    }
                groups[c_key]["expenses"].append(exp)

            multiple_groups = len(groups) > 1
            for idx, (group_key, g_data) in enumerate(groups.items(), start=1):
                g_expenses = g_data["expenses"]
                g_comp_name = g_data["company_name"]
                is_avare = g_data.get("is_avare", False)
                pdf_subtitle = "Parceria Avaré" if is_avare else None

                exp_user_ids = list(set([exp.user_id for exp in g_expenses if getattr(exp, 'user_id', None)]))
                target_uid = exp_user_ids[0] if exp_user_ids else None

                if multiple_groups:
                    if is_avare:
                        export_record_name = f"{body.name} - {g_comp_name} - Parceria Avaré"
                    else:
                        export_record_name = f"{body.name} - {g_comp_name}"
                    file_basename = f"exportacao_{timestamp}_{idx}.pdf"
                else:
                    if is_avare:
                        export_record_name = f"{body.name} - Parceria Avaré"
                    elif g_comp_name and g_comp_name.lower() not in body.name.lower():
                        export_record_name = f"{body.name} - {g_comp_name}"
                    else:
                        export_record_name = body.name
                    file_basename = f"exportacao_{timestamp}.pdf"

                rel_filename = f"exports/{file_basename}"
                abs_filepath = os.path.join(EXPORT_DIR, file_basename)

                generate_export_pdf(
                    g_expenses,
                    body.name,
                    abs_filepath,
                    generator_name=current_user.name,
                    company_name=g_comp_name,
                    view_mode=sort_key,
                    subtitle=pdf_subtitle
                )

                if storage.enabled():
                    try:
                        storage.upload_file(rel_filename, abs_filepath)
                    except Exception as st_err:
                        print(f"[exports] aviso ao enviar storage: {st_err}")

                export = models.Export(
                    name=export_record_name,
                    created_by=current_user.id,
                    target_user_id=target_uid,
                    expense_user_ids=json.dumps(exp_user_ids) if exp_user_ids else None,
                    expense_ids=json.dumps([e.id for e in g_expenses]),
                    export_type="Padrão",
                    file_path=rel_filename,
                )
                db.add(export)
                db.commit()
                db.refresh(export)

                for exp in g_expenses:
                    exp.export_id = export.id
                db.commit()

                created_exports.append(export)

        zip_url = None
        if len(created_exports) > 1:
            try:
                import zipfile
                zip_filename = f"exportacao_{timestamp}_pacote.zip"
                zip_abs_path = os.path.join(EXPORT_DIR, zip_filename)
                zip_rel_path = f"exports/{zip_filename}"
                with zipfile.ZipFile(zip_abs_path, 'w', zipfile.ZIP_DEFLATED) as zipf:
                    for ex in created_exports:
                        p_abs = os.path.join(EXPORT_DIR, os.path.basename(ex.file_path))
                        if os.path.exists(p_abs):
                            clean_pdf_name = re.sub(r'[\\/*?:"<>|]', '_', ex.name).strip()
                            zipf.write(p_abs, arcname=f"{clean_pdf_name}.pdf")
                if storage.enabled():
                    try:
                        storage.upload_file(zip_rel_path, zip_abs_path)
                    except Exception as st_err:
                        print(f"[exports] aviso ao enviar zip para storage: {st_err}")
                zip_url = f"/api/exports/download-zip/{timestamp}"
            except Exception as zip_err:
                print(f"[exports] erro ao gerar pacote zip: {zip_err}")

        # Push no celular: avisa cada colaborador que teve relatório gerado (uma vez por pessoa)
        try:
            from services.push_notifications import notify_report_generated
            notified = {}
            for ex in created_exports:
                uids = set()
                if getattr(ex, 'target_user_id', None):
                    uids.add(ex.target_user_id)
                if getattr(ex, 'expense_user_ids', None):
                    try:
                        uids.update(int(u) for u in json.loads(ex.expense_user_ids) if u)
                    except Exception:
                        pass
                for uid in uids:
                    notified.setdefault(uid, ex.name)
            for uid, rep_name in notified.items():
                notify_report_generated(uid, rep_name)
        except Exception as push_err:
            print(f"[exports] aviso: push de relatório não enviado: {push_err}")

        res = _export_dict(created_exports[0])
        res["exports"] = [_export_dict(e) for e in created_exports]
        res["count"] = len(created_exports)
        if zip_url:
            res["zip_url"] = zip_url
        return res
    except HTTPException:
        raise
    except Exception as e:
        import traceback
        traceback.print_exc()
        db.rollback()
        err_msg = str(e).lower()
        if "column" in err_msg or "relation" in err_msg or "undefined" in err_msg:
            try:
                from sqlalchemy import text
                from database import engine, IS_SQLITE
                if not IS_SQLITE:
                    with engine.begin() as conn:
                        conn.execute(text("""
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS target_user_id INTEGER REFERENCES users(id);
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS expense_user_ids TEXT;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS expense_ids TEXT;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS email_sent BOOLEAN DEFAULT FALSE;
                            ALTER TABLE exports ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMP;
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS export_id INTEGER REFERENCES exports(id);
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS finalized_by INTEGER REFERENCES users(id);
                            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMP;
                        """))
                else:
                    with engine.begin() as conn:
                        for col, c_type in [("target_user_id", "INTEGER"), ("expense_user_ids", "TEXT"), ("expense_ids", "TEXT"), ("email_sent", "BOOLEAN DEFAULT 0")]:
                            try:
                                conn.execute(text(f"ALTER TABLE exports ADD COLUMN {col} {c_type};"))
                            except Exception:
                                pass
            except Exception as ddl_err:
                print(f"[export] auto-ddl error: {ddl_err}")
        raise HTTPException(status_code=500, detail=f"Erro ao gerar relatório: {str(e)}")


@router.get("/download-zip/{timestamp}")
def download_export_zip(
    timestamp: int,
    current_user: models.User = Depends(auth.get_current_user)
):
    zip_filename = f"exportacao_{timestamp}_pacote.zip"
    abs_path = os.path.join(EXPORT_DIR, zip_filename)
    if not os.path.exists(abs_path) and storage.enabled():
        data = storage.download_bytes(f"exports/{zip_filename}")
        if data:
            os.makedirs(EXPORT_DIR, exist_ok=True)
            with open(abs_path, "wb") as f:
                f.write(data)
    if os.path.exists(abs_path):
        return FileResponse(
            abs_path,
            filename=f"Relatorios_{timestamp}.zip",
            media_type="application/zip"
        )
    raise HTTPException(404, "Arquivo ZIP não encontrado.")


@router.get("/{export_id}/download")
def download_export(
    export_id: int,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    export = db.query(models.Export).filter(models.Export.id == export_id).first()
    if not export:
        raise HTTPException(404, "Exportação não encontrada")

    # Verificar permissão para usuário comum
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro, models.UserRole.aprovador]:
        is_creator = export.created_by == current_user.id
        is_target = getattr(export, 'target_user_id', None) == current_user.id
        is_in_list = False
        if getattr(export, 'expense_user_ids', None):
            try:
                uids = json.loads(export.expense_user_ids)
                is_in_list = current_user.id in uids
            except Exception:
                is_in_list = str(current_user.id) in (export.expense_user_ids or "")
        if not (is_creator or is_target or is_in_list):
            raise HTTPException(403, "Acesso negado para este relatório")

    # Localizar ou obter o arquivo PDF
    file_basename = os.path.basename(export.file_path or f"exportacao_{export.id}.pdf")
    candidates = [
        export.file_path,
        os.path.join(EXPORT_DIR, file_basename),
        os.path.join("/tmp/exports", file_basename),
        os.path.join("exports", file_basename),
    ]
    if export.file_path:
        candidates.append(os.path.join("/tmp", export.file_path.lstrip("/")))

    found_path = None
    for cand in candidates:
        if cand and os.path.isfile(cand):
            found_path = cand
            break

    # 2. Se não achou no disco local, tentar baixar do Supabase Storage
    if not found_path and storage.enabled():
        data = storage.download_bytes(f"exports/{file_basename}")
        if not data and export.file_path:
            data = storage.download_bytes(export.file_path.lstrip("/"))
        if data:
            os.makedirs(EXPORT_DIR, exist_ok=True)
            save_path = os.path.join(EXPORT_DIR, file_basename)
            try:
                with open(save_path, "wb") as f:
                    f.write(data)
                found_path = save_path
            except Exception:
                ascii_filename, disp_header = _make_disposition_header(export.name, inline=True)
                return Response(
                    content=data,
                    media_type="application/pdf",
                    headers={"Content-Disposition": disp_header}
                )

    # 3. Se ainda não encontrou (ex: efêmero no Vercel), regenerar o PDF a partir das despesas no banco
    if not found_path:
        expenses = []
        is_avare_report = "parceria avar" in (export.name or "").lower()

        # a) Se export.expense_ids estiver gravado, busca exatamente as despesas vinculadas a este relatório
        if getattr(export, 'expense_ids', None):
            try:
                exp_id_list = json.loads(export.expense_ids)
                if exp_id_list:
                    expenses = db.query(models.Expense).options(
                        joinedload(models.Expense.cost_center).joinedload(models.CostCenter.company),
                        joinedload(models.Expense.user),
                        joinedload(models.Expense.category)
                    ).filter(models.Expense.id.in_(exp_id_list))\
                     .order_by(models.Expense.expense_date.asc(), models.Expense.id.asc()).all()
            except Exception:
                pass

        # b) Se não encontrou por expense_ids, busca por export_id
        if not expenses:
            expenses = db.query(models.Expense).options(
                joinedload(models.Expense.cost_center).joinedload(models.CostCenter.company),
                joinedload(models.Expense.user),
                joinedload(models.Expense.category)
            ).filter(models.Expense.export_id == export.id)\
             .order_by(models.Expense.expense_date.asc(), models.Expense.id.asc()).all()

        # c) Se ainda não encontrou (relatório legado ou export_id sobrescrito):
        if not expenses and getattr(export, 'target_user_id', None):
            all_user_exps = db.query(models.Expense).options(
                joinedload(models.Expense.cost_center).joinedload(models.CostCenter.company),
                joinedload(models.Expense.user),
                joinedload(models.Expense.category)
            ).filter(
                models.Expense.user_id == export.target_user_id,
                models.Expense.status == models.ExpenseStatus.finalizado
            ).order_by(models.Expense.expense_date.asc(), models.Expense.id.asc()).all()

            if is_avare_report:
                expenses = [e for e in all_user_exps if is_parceria_avare_cc(e.cost_center, db=db, cc_id=e.cost_center_id)]
            else:
                expenses = [e for e in all_user_exps if not is_parceria_avare_cc(e.cost_center, db=db, cc_id=e.cost_center_id)]

        pdf_subtitle = "Parceria Avaré" if is_avare_report else None
        if not pdf_subtitle and expenses and all(is_parceria_avare_cc(e.cost_center, db=db, cc_id=e.cost_center_id) for e in expenses):
            pdf_subtitle = "Parceria Avaré"

        # Tenta identificar o nome da empresa a partir das despesas ou do nome do relatório
        reg_comp_name = None
        if expenses:
            comp_names = [
                e.cost_center.company.name
                for e in expenses
                if getattr(e, 'cost_center', None) and getattr(e.cost_center, 'company', None) and e.cost_center.company.name
            ]
            if comp_names:
                reg_comp_name = comp_names[0]

        os.makedirs(EXPORT_DIR, exist_ok=True)
        gen_path = os.path.join(EXPORT_DIR, file_basename)
        try:
            generate_export_pdf(
                expenses=expenses,
                export_name=export.name,
                output_path=gen_path,
                generator_name=export.creator.name if export.creator else "Sistema Moura Leite",
                company_name=reg_comp_name,
                view_mode="category",
                subtitle=pdf_subtitle
            )
            found_path = gen_path
            if storage.enabled():
                storage.upload_file(f"exports/{file_basename}", gen_path)
        except Exception as e:
            print(f"[exports] erro ao regenerar relatório {export.id}: {e}")

    if not found_path or not os.path.isfile(found_path):
        raise HTTPException(404, "Arquivo não encontrado")

    ascii_filename, disp_header = _make_disposition_header(export.name, inline=True)
    return FileResponse(
        found_path,
        media_type="application/pdf",
        filename=ascii_filename,
        headers={"Content-Disposition": disp_header}
    )


@router.delete("/{export_id}", status_code=204)
def delete_export(
    export_id: int,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro]:
        raise HTTPException(403, "Apenas administradores e financeiro podem excluir relatórios.")

    export = db.query(models.Export).filter(models.Export.id == export_id).first()
    if not export:
        raise HTTPException(404, "Exportação não encontrada")

    try:
        # Desvincula todas as despesas que apontam para esta exportação para não violar a FK
        db.query(models.Expense).filter(models.Expense.export_id == export.id).update(
            {models.Expense.export_id: None},
            synchronize_session=False
        )
        db.flush()

        # Remove arquivos do disco local e /tmp se existirem
        if export.file_path:
            candidates = [
                export.file_path,
                os.path.join("exports", os.path.basename(export.file_path)),
                os.path.join("/tmp", export.file_path.lstrip("/")),
                os.path.join("/tmp", "exports", os.path.basename(export.file_path)),
            ]
            for p in candidates:
                if p and os.path.exists(p):
                    try:
                        os.remove(p)
                    except Exception:
                        pass

            # Remove do Supabase Storage se habilitado
            if storage.enabled():
                try:
                    storage._delete(export.file_path.lstrip("/"))
                except Exception:
                    pass

        db.delete(export)
        db.commit()
    except Exception as e:
        db.rollback()
        print(f"[delete_export] Erro ao excluir exportação {export_id}: {e}")
        raise HTTPException(500, f"Erro ao excluir relatório: {str(e)}")



@router.post("/{export_id}/send-email")
def send_export_email(
    export_id: int,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro]:
        raise HTTPException(403, "Apenas administradores e financeiro podem enviar relatórios por e-mail.")

    export = db.query(models.Export).filter(models.Export.id == export_id).first()
    if not export:
        raise HTTPException(404, "Exportação não encontrada")

    target_user = getattr(export, 'target_user', None)
    if not target_user and getattr(export, 'target_user_id', None):
        target_user = db.query(models.User).filter(models.User.id == export.target_user_id).first()
    if not target_user:
        target_user = export.creator

    if not target_user or not target_user.email:
        raise HTTPException(400, "Usuário destinatário ou e-mail não encontrado para este relatório.")

    from datetime import datetime as dt_cls
    ref_dt = export.created_at or dt_cls.utcnow()
    exp_year = ref_dt.year
    exp_month = ref_dt.month

    sched = db.query(models.PaymentSchedule).filter(
        models.PaymentSchedule.year == exp_year,
        models.PaymentSchedule.month == exp_month
    ).first()

    if sched and sched.payment_date:
        fmt_date = sched.payment_date.strftime('%d/%m/%Y')
        payment_info_text = f"O pagamento será realizado no dia {fmt_date}."
    else:
        fmt_date = "em breve"
        payment_info_text = "O pagamento será realizado em breve."

    fmt_approval = sched.approval_date.strftime('%d/%m/%Y') if (sched and sched.approval_date) else ""
    fmt_closing = sched.closing_date.strftime('%d/%m/%Y') if (sched and sched.closing_date) else ""

    tmpl = db.query(models.EmailTemplate).filter(models.EmailTemplate.key == "payment_date").first()
    if tmpl:
        email_title = tmpl.subject.replace("{nome_usuario}", target_user.name or "")\
                                  .replace("{nome_relatorio}", export.name or "")\
                                  .replace("{data_pagamento}", fmt_date)\
                                  .replace("{data_fechamento}", fmt_closing)\
                                  .replace("{data_aprovação}", fmt_approval)\
                                  .replace("{data_aprovacao}", fmt_approval)\
                                  .replace("{mes_ano}", f"{exp_month:02d}/{exp_year}")
        email_body = tmpl.body.replace("{nome_usuario}", target_user.name or "")\
                              .replace("{nome_relatorio}", export.name or "")\
                              .replace("{data_pagamento}", fmt_date)\
                              .replace("{data_fechamento}", fmt_closing)\
                              .replace("{data_aprovação}", fmt_approval)\
                              .replace("{data_aprovacao}", fmt_approval)\
                              .replace("{mes_ano}", f"{exp_month:02d}/{exp_year}")
    else:
        email_title = f"Reembolso ({export.name})"
        email_body = (
            f"Olá {target_user.name},\n\n"
            f"Segue relatório de reembolso de despesas para sua conferência.\n"
            f"{payment_info_text}\n\n"
            f"Nos avise qualquer divergência.\n\n"
            f"Atenciosamente,\n"
            f"Moura Leite Loteamentos"
        )

    try:
        sent = send_report_email(
            user_name=target_user.name,
            user_email=target_user.email,
            report_name=export.name,
            pdf_path=export.file_path,
            payment_info_text=payment_info_text,
            custom_subject=email_title,
            custom_body=email_body
        )
        if not sent:
            raise HTTPException(
                status_code=500,
                detail=f"Não foi possível enviar o e-mail para {target_user.email}. Verifique as configurações de envio."
            )
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Erro ao enviar e-mail: {exc}")


    audit = models.AuditLog(
        action="EMAIL_REPORT",
        target_email=target_user.email,
        admin_id=current_user.id,
        admin_name=current_user.name,
        status="sucesso",
        details=f"Relatório '{export.name}' enviado para {target_user.email}"
    )
    db.add(audit)

    # Marcar email_sent = True nas despesas vinculadas a este export e no próprio export
    export.email_sent = True
    export.email_sent_at = dt_cls.utcnow()

    linked_expenses = db.query(models.Expense).filter(models.Expense.export_id == export.id).all()
    if not linked_expenses and getattr(export, 'target_user_id', None):
        linked_expenses = db.query(models.Expense).filter(
            models.Expense.user_id == export.target_user_id,
            models.Expense.status == models.ExpenseStatus.finalizado
        ).all()
    for exp in linked_expenses:
        exp.email_sent = True

    db.commit()

    return {
        "success": True,
        "message": f"E-mail com o relatório '{export.name}' enviado com sucesso para {target_user.name} ({target_user.email})!",
        "target_email": target_user.email,
        "title": email_title,
        "body": email_body
    }


def _render_report_email(db: Session, target_user, report_names: list, ref_dt):
    """Monta assunto, corpo e texto de pagamento do e-mail de relatório(s) usando o modelo 'payment_date'."""
    sched = db.query(models.PaymentSchedule).filter(
        models.PaymentSchedule.year == ref_dt.year,
        models.PaymentSchedule.month == ref_dt.month
    ).first()

    if sched and sched.payment_date:
        fmt_date = sched.payment_date.strftime('%d/%m/%Y')
        payment_info_text = f"O pagamento será realizado no dia {fmt_date}."
    else:
        fmt_date = "em breve"
        payment_info_text = "O pagamento será realizado em breve."

    fmt_approval = sched.approval_date.strftime('%d/%m/%Y') if (sched and sched.approval_date) else ""
    fmt_closing = sched.closing_date.strftime('%d/%m/%Y') if (sched and sched.closing_date) else ""
    names_text = ", ".join(n or "" for n in report_names)

    def _fill(text: str) -> str:
        return (text or "").replace("{nome_usuario}", target_user.name or "")\
                           .replace("{nome_relatorio}", names_text)\
                           .replace("{data_pagamento}", fmt_date)\
                           .replace("{data_fechamento}", fmt_closing)\
                           .replace("{data_aprovação}", fmt_approval)\
                           .replace("{data_aprovacao}", fmt_approval)\
                           .replace("{mes_ano}", f"{ref_dt.month:02d}/{ref_dt.year}")

    tmpl = db.query(models.EmailTemplate).filter(models.EmailTemplate.key == "payment_date").first()
    if tmpl:
        email_title = _fill(tmpl.subject)
        email_body = _fill(tmpl.body)
        if len(report_names) > 1:
            email_body = email_body.replace(
                "Segue relatório de reembolso",
                f"Seguem {len(report_names)} relatórios de reembolso"
            )
    else:
        email_title = f"Reembolso ({names_text})"
        intro = (
            "Segue relatório de reembolso de despesas para sua conferência."
            if len(report_names) == 1 else
            f"Seguem {len(report_names)} relatórios de reembolso de despesas para sua conferência."
        )
        email_body = (
            f"Olá {target_user.name},\n\n"
            f"{intro}\n"
            f"{payment_info_text}\n\n"
            f"Nos avise qualquer divergência.\n\n"
            f"Atenciosamente,\n"
            f"Moura Leite Loteamentos"
        )
    return email_title, email_body, payment_info_text


def _export_target_user(db: Session, export):
    target_user = getattr(export, 'target_user', None)
    if not target_user and getattr(export, 'target_user_id', None):
        target_user = db.query(models.User).filter(models.User.id == export.target_user_id).first()
    if not target_user:
        target_user = export.creator
    return target_user


@router.post("/bulk-send-emails")
def bulk_send_export_emails(
    body: schemas.BulkExportEmailRequest,
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    if current_user.role not in [models.UserRole.admin, models.UserRole.financeiro]:
        raise HTTPException(403, "Apenas administradores e financeiro podem enviar relatórios por e-mail.")

    if not body.export_ids:
        raise HTTPException(400, "Nenhum relatório selecionado.")

    exports = db.query(models.Export).filter(models.Export.id.in_(body.export_ids)).order_by(models.Export.id).all()
    if not exports:
        raise HTTPException(404, "Nenhum relatório encontrado para os IDs fornecidos.")

    from datetime import datetime as dt_cls
    now_utc = dt_cls.utcnow()
    sent_count = 0
    failed_count = 0
    emails_count = 0
    errors = []

    # Agrupa os relatórios por colaborador: quem tem vários relatórios (ex.: Parceria Avaré
    # separada, ou mais de uma empresa) recebe um único e-mail com todos os PDFs anexados.
    groups = {}
    for export in exports:
        target_user = _export_target_user(db, export)
        if not target_user or not target_user.email:
            failed_count += 1
            errors.append(f"{export.name}: colaborador sem e-mail cadastrado")
            continue
        key = target_user.email.strip().lower()
        groups.setdefault(key, {"user": target_user, "exports": []})["exports"].append(export)

    group_list = list(groups.values())
    for idx, grp in enumerate(group_list):
        target_user = grp["user"]
        grp_exports = grp["exports"]
        report_names = [e.name for e in grp_exports]
        ref_dt = max((e.created_at or now_utc) for e in grp_exports)
        email_title, email_body, payment_info_text = _render_report_email(db, target_user, report_names, ref_dt)

        try:
            sent = send_report_email(
                user_name=target_user.name,
                user_email=target_user.email,
                payment_info_text=payment_info_text,
                custom_subject=email_title,
                custom_body=email_body,
                reports=[{"name": e.name, "pdf_path": e.file_path} for e in grp_exports]
            )
            if not sent:
                failed_count += len(grp_exports)
                errors.append(f"{', '.join(report_names)}: falha no envio para {target_user.email}")
                continue
        except Exception as exc:
            print(f"[bulk_send_export_emails] Erro ao enviar para {target_user.email}: {exc}")
            failed_count += len(grp_exports)
            errors.append(f"{', '.join(report_names)}: {exc}")
            continue

        for export in grp_exports:
            export.email_sent = True
            export.email_sent_at = now_utc

            linked_expenses = db.query(models.Expense).filter(models.Expense.export_id == export.id).all()
            if not linked_expenses and getattr(export, 'target_user_id', None):
                linked_expenses = db.query(models.Expense).filter(
                    models.Expense.user_id == export.target_user_id,
                    models.Expense.status == models.ExpenseStatus.finalizado
                ).all()
            for exp in linked_expenses:
                exp.email_sent = True

        names_desc = "', '".join(report_names)
        audit = models.AuditLog(
            action="EMAIL_REPORT_BULK",
            target_email=target_user.email,
            admin_id=current_user.id,
            admin_name=current_user.name,
            status="sucesso",
            details=(
                f"Relatório '{names_desc}' enviado em lote para {target_user.email}"
                if len(report_names) == 1 else
                f"{len(report_names)} relatórios ('{names_desc}') enviados em um único e-mail para {target_user.email}"
            )
        )
        db.add(audit)
        sent_count += len(grp_exports)
        emails_count += 1

        # Espaçar envios em lote para respeitar a taxa do Exchange Online (~30 e-mails/minuto = 1 a cada 2s)
        if idx < len(group_list) - 1:
            time.sleep(2.0)

    db.commit()

    if sent_count == 0 and failed_count:
        raise HTTPException(500, "Nenhum relatório foi enviado. " + "; ".join(errors))

    message = f"{sent_count} relatório(s) enviado(s) em {emails_count} e-mail(s) com sucesso!"
    if failed_count:
        message += f" {failed_count} não enviado(s): " + "; ".join(errors)

    return {
        "success": True,
        "total": len(exports),
        "sent": sent_count,
        "failed": failed_count,
        "emails": emails_count,
        "errors": errors or None,
        "message": message
    }


def _export_dict(e: models.Export) -> dict:
    return {
        "id": e.id,
        "name": e.name,
        "created_by": e.created_by,
        "target_user_id": getattr(e, 'target_user_id', None),
        "expense_user_ids": json.loads(e.expense_user_ids) if getattr(e, 'expense_user_ids', None) else [],
        "export_type": e.export_type,
        "file_path": e.file_path,
        "email_sent": bool(getattr(e, 'email_sent', False)),
        "email_sent_at": e.email_sent_at.isoformat() if getattr(e, 'email_sent_at', None) else None,
        "created_at": e.created_at.isoformat() if e.created_at else None,
        "creator_name": e.creator.name if e.creator else "-",
        "creator_email": e.creator.email if e.creator else "-",
        "target_user_name": e.target_user.name if getattr(e, 'target_user', None) else None,
    }
