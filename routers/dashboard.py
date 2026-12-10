from typing import Optional
from datetime import datetime
from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session
from sqlalchemy import func, or_, and_, extract
from database import get_db
import models, schemas, auth

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])


@router.get("/summary")
def get_summary(
    scope: str = Query("personal", description="personal, team, financial or all"),
    month: Optional[str] = Query(None, description="Filtro de mês no formato YYYY-MM"),
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    is_admin_fin = current_user.role in [models.UserRole.admin, models.UserRole.financeiro]
    is_approver = current_user.role == models.UserRole.aprovador

    # Base query
    base = db.query(models.Expense)

    if scope in ["team", "time"] and (is_approver or is_admin_fin):
        # Escopo de equipe: despesas de outros usuários para aprovação
        base = base.filter(models.Expense.user_id != current_user.id)
        if is_approver:
            import json
            rules = []
            if getattr(current_user, 'approver_rules', None):
                try: rules = json.loads(current_user.approver_rules)
                except Exception: pass

            if rules:
                rule_conditions = []
                for r in rules:
                    f_ids = r.get("function_ids", [])
                    d_ids = r.get("department_ids", [])
                    cond_f = models.User.job_function_id.in_(f_ids) if f_ids else None
                    cond_d = or_(models.User.cost_center_id.in_(d_ids), models.Expense.cost_center_id.in_(d_ids)) if d_ids else None
                    if cond_f is not None and cond_d is not None:
                        rule_conditions.append(and_(cond_f, cond_d))
                    elif cond_f is not None:
                        rule_conditions.append(cond_f)
                    elif cond_d is not None:
                        rule_conditions.append(cond_d)
                if rule_conditions:
                    base = base.join(models.User, models.Expense.user_id == models.User.id).filter(or_(*rule_conditions))
                else:
                    base = base.filter(models.Expense.user_id == -1)
            else:
                app_cc_ids = []
                if current_user.approver_of:
                    try: app_cc_ids = json.loads(current_user.approver_of)
                    except Exception: pass
                if not app_cc_ids and current_user.cost_center_id:
                    app_cc_ids = [current_user.cost_center_id]

                app_func_ids = []
                if current_user.approver_of_functions:
                    try: app_func_ids = json.loads(current_user.approver_of_functions)
                    except Exception: pass

                if app_cc_ids or app_func_ids:
                    base = base.join(models.User, models.Expense.user_id == models.User.id)
                    if app_cc_ids:
                        base = base.filter(or_(models.User.cost_center_id.in_(app_cc_ids), models.Expense.cost_center_id.in_(app_cc_ids)))
                    if app_func_ids:
                        base = base.filter(models.User.job_function_id.in_(app_func_ids))
                else:
                    base = base.filter(models.Expense.user_id == -1)

        pending_tasks = base.filter(
            models.Expense.status == models.ExpenseStatus.aguardando_aprovacao
        ).count()
    elif scope in ["all", "financial", "financeiro"] and is_admin_fin:
        # Escopo geral financeiro: alçada de cada perfil
        if current_user.role == models.UserRole.financeiro:
            # Perfil Financeiro: apenas o que depende de sua alçada/ação para finalizar
            # ("Aguardando Finalização do Financeiro" e compatibilidade com 'aprovado')
            pending_tasks = base.filter(
                models.Expense.status.in_([
                    models.ExpenseStatus.aguardando_finalizacao,
                    models.ExpenseStatus.aprovado
                ])
            ).count()
        else:
            # Perfil Administrador: visão de todas as pendências da empresa
            pending_tasks = base.filter(
                or_(
                    models.Expense.status.in_([
                        models.ExpenseStatus.aguardando_aprovacao,
                        models.ExpenseStatus.aguardando_finalizacao,
                        models.ExpenseStatus.aprovado
                    ]),
                    and_(
                        models.Expense.status == models.ExpenseStatus.finalizado,
                        or_(models.Expense.sienge_title == None, models.Expense.sienge_title == '')
                    )
                )
            ).count()
    else:
        # Escopo pessoal: despesas rejeitadas que precisam de correção pelo próprio usuário
        scope = "personal"
        base = base.filter(models.Expense.user_id == current_user.id)
        pending_tasks = db.query(models.Expense).filter(
            models.Expense.user_id == current_user.id,
            models.Expense.status == models.ExpenseStatus.rejeitado
        ).count()

    # Filtro opcional por mês (YYYY-MM)
    if month and len(month.strip()) == 7:
        m_clean = month.strip()
        try:
            y_val, m_val = int(m_clean[:4]), int(m_clean[5:7])
            base = base.filter(
                extract('year', models.Expense.expense_date) == y_val,
                extract('month', models.Expense.expense_date) == m_val,
            )
        except ValueError:
            pass

    def total_by_status(*status_vals):
        result = base.filter(models.Expense.status.in_(status_vals)).with_entities(
            func.coalesce(func.sum(models.Expense.amount), 0)
        ).scalar()
        return float(result or 0)

    # Expenses by category (top 6) — pedágio lançado junto da quilometragem
    # aparece separado como categoria própria "Pedágio".
    cat_query = (
        base.join(models.Category, models.Expense.category_id == models.Category.id)
        .with_entities(
            models.Category.name,
            func.coalesce(func.sum(models.Expense.amount), 0).label("total")
        )
        .group_by(models.Category.name)
        .all()
    )
    cat_totals = {row[0]: float(row[1] or 0) for row in cat_query}

    from toll_utils import parse_toll, is_km_category_name, TOLL_LABEL
    km_with_toll = (
        base.join(models.Category, models.Expense.category_id == models.Category.id)
        .filter(or_(models.Expense.notes.like("%gio:%"), models.Expense.description.like("%gio:%")))
        .with_entities(models.Category.name, models.Expense.amount, models.Expense.description, models.Expense.notes)
        .all()
    )
    for cat_name, amt, desc, notes in km_with_toll:
        if not is_km_category_name(cat_name):
            continue
        toll = parse_toll(desc, notes)
        if toll <= 0 or toll >= float(amt or 0):
            continue
        cat_totals[cat_name] = cat_totals.get(cat_name, 0.0) - toll
        cat_totals[TOLL_LABEL] = cat_totals.get(TOLL_LABEL, 0.0) + toll

    expenses_by_category = [
        {"category": name, "total": round(total, 2)}
        for name, total in sorted(cat_totals.items(), key=lambda kv: kv[1], reverse=True)
        if total > 0.004
    ][:6]

    # Last 5 expenses
    recent = (
        base.order_by(models.Expense.expense_date.desc(), models.Expense.id.desc())
        .limit(5)
        .all()
    )

    return {
        "total_a_enviar": 0.0,
        "total_aguardando_aprovacao": total_by_status(models.ExpenseStatus.aguardando_aprovacao),
        "total_aguardando_finalizacao": total_by_status(models.ExpenseStatus.aguardando_finalizacao, models.ExpenseStatus.aprovado),
        "total_pago": total_by_status(models.ExpenseStatus.pago, models.ExpenseStatus.enviado),
        "pending_tasks": pending_tasks,
        "expenses_by_category": expenses_by_category,
        "recent_expenses": [_expense_dict(e) for e in recent],
        "is_finance_admin": is_admin_fin,
        "is_approver": is_approver,
        "scope": scope,
        "month": month,
    }


@router.get("/notifications")
def get_notifications(
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    """Notificações do colaborador.

    O colaborador só é avisado em três situações:
      1. Despesa reprovada
      2. Relatório de reembolso gerado
      3. Despesa paga
    Etapas intermediárias (enviada, aprovada, aguardando finalização) não geram aviso.
    Cada item traz "read": True quando o colaborador já abriu o sino depois do aviso.
    """
    seen_at = None
    try:
        rec = db.query(models.NotificationRead).filter(models.NotificationRead.user_id == current_user.id).first()
        seen_at = rec.seen_at if rec else None
    except Exception:
        db.rollback()
        seen_at = None

    notable_statuses = [
        models.ExpenseStatus.rejeitado,
        models.ExpenseStatus.pago,
    ]
    expenses = (
        db.query(models.Expense)
        .filter(
            models.Expense.user_id == current_user.id,
            models.Expense.status.in_(notable_statuses)
        )
        .order_by(models.Expense.updated_at.desc() if hasattr(models.Expense, 'updated_at') else models.Expense.created_at.desc())
        .limit(20)
        .all()
    )

    notifications = []
    for e in expenses:
        status_val = e.status.value if hasattr(e.status, 'value') else str(e.status)

        if status_val == "rejeitado":
            dt = getattr(e, 'rejected_at', None)
        else:
            dt = getattr(e, 'paid_at', None)
        dt = dt or getattr(e, 'updated_at', None) or getattr(e, 'created_at', None)
        formatted_dt = dt.strftime("%d/%m/%Y") if dt else str(e.expense_date)

        if status_val == "rejeitado":
            rejecter_name = e.rejecter.name if getattr(e, 'rejecter', None) else "Administrador"
            rejection_reason = e.rejection_reason or "Despesa fora da política"
            title = "❌ Despesa Reprovada"
            message = f"Despesa #{e.id} ({e.description}) reprovada por {rejecter_name}. Motivo: {rejection_reason}"
        else:
            title = "💰 Despesa Paga"
            message = f"Despesa #{e.id} ({e.description}) paga no valor de R$ {e.amount:.2f}"

        notifications.append({
            "id": e.id,
            "expense_id": e.id,
            "title": title,
            "message": message,
            "status": status_val,
            "date": formatted_dt,
            "timestamp": (dt.isoformat() + "Z") if dt else None,
            "read": bool(seen_at and dt and dt <= seen_at),
        })

    # Notificações de relatórios de exportação gerados para o usuário
    uid_str = f"%{current_user.id}%"
    exports = (
        db.query(models.Export)
        .filter(
            (models.Export.target_user_id == current_user.id) |
            (models.Export.expense_user_ids.like(uid_str))
        )
        .order_by(models.Export.created_at.desc())
        .limit(10)
        .all()
    )

    for ex in exports:
        dt = ex.created_at
        formatted_dt = dt.strftime("%d/%m/%Y") if dt else ""
        notifications.append({
            "id": f"export_{ex.id}",
            "expense_id": None,
            "title": "📄 Relatório de Reembolso Gerado",
            "message": f"Foi gerado o seu relatório de reembolso do mês ({ex.name}).",
            "status": "finalizado",
            "date": formatted_dt,
            "timestamp": (dt.isoformat() + "Z") if dt else None,
            "read": bool(seen_at and dt and dt <= seen_at),
        })

    # Mais recentes primeiro, misturando despesas e relatórios
    notifications.sort(key=lambda n: n.get("timestamp") or "", reverse=True)
    return notifications


@router.post("/notifications/read")
def mark_notifications_read(
    current_user: models.User = Depends(auth.get_current_user),
    db: Session = Depends(get_db)
):
    """Marca todas as notificações atuais do colaborador como lidas."""
    now = datetime.utcnow()
    rec = db.query(models.NotificationRead).filter(models.NotificationRead.user_id == current_user.id).first()
    if rec:
        rec.seen_at = now
    else:
        db.add(models.NotificationRead(user_id=current_user.id, seen_at=now))
    db.commit()
    return {"success": True, "seen_at": now.isoformat() + "Z"}


def _expense_dict(e: models.Expense):
    return {
        "id": e.id,
        "description": e.description,
        "amount": e.amount,
        "expense_date": str(e.expense_date),
        "status": e.status.value if hasattr(e.status, 'value') else e.status,
        "user_name": e.user.name if e.user else "-",
        "category_name": e.category.name if e.category else "-",
        "cost_center": f"{e.cost_center.code} | {e.cost_center.name}" if e.cost_center else "-",
    }



def _expense_dict(e: models.Expense):
    return {
        "id": e.id,
        "description": e.description,
        "amount": e.amount,
        "expense_date": str(e.expense_date),
        "status": e.status.value if hasattr(e.status, 'value') else e.status,
        "user_name": e.user.name if e.user else "-",
        "category_name": e.category.name if e.category else "-",
        "cost_center": f"{e.cost_center.code} | {e.cost_center.name}" if e.cost_center else "-",
    }
