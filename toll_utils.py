"""Utilitários para separar o pedágio do valor de quilometragem.

O pedágio é lançado junto com a quilometragem (mesma despesa, valor somado),
e fica registrado no texto das observações/descrição como "Pedágio: R$ 20,00".
Estas funções extraem esse valor para que painéis e relatórios mostrem
Quilometragem e Pedágio separados, sem alterar a despesa gravada.
"""
import re
from datetime import datetime, timedelta
from typing import List, Optional, Tuple

TOLL_LABEL = "Pedágio"

_TOLL_RE = re.compile(r"Ped[aá]gio:\s*(?:R\$\s*)?([\d.,]+)", re.IGNORECASE)
_POINTS_RE = re.compile(r"\[Praças:\s*(.*?)\]", re.IGNORECASE | re.DOTALL)


def is_km_category_name(name: Optional[str]) -> bool:
    n = (name or "").lower()
    return "quilometragem" in n or "km" in n


def _parse_brl(num: str) -> Optional[float]:
    s = (num or "").strip().strip(".,")
    if not s:
        return None
    try:
        if "," in s:
            return float(s.replace(".", "").replace(",", "."))
        return float(s)
    except ValueError:
        return None


def parse_toll(description: Optional[str], notes: Optional[str]) -> float:
    """Retorna o valor do pedágio registrado no texto (0 se não houver)."""
    for text in (notes, description):
        if not text:
            continue
        m = _TOLL_RE.search(text)
        if m:
            val = _parse_brl(m.group(1))
            if val and val > 0:
                return round(val, 2)
    return 0.0


def parse_toll_points(description: Optional[str], notes: Optional[str]) -> List[str]:
    for text in (notes, description):
        if not text:
            continue
        m = _POINTS_RE.search(text)
        if m:
            return [p.strip() for p in re.split(r";", m.group(1)) if p.strip()]
    return []


def split_km_toll(expense) -> Tuple[float, float]:
    """(valor_km, valor_pedagio) de uma despesa. Para despesas que não são de
    quilometragem ou sem pedágio, retorna (amount, 0)."""
    amount = float(getattr(expense, "amount", 0) or 0)
    cat = getattr(expense, "category", None)
    if not is_km_category_name(getattr(cat, "name", "") if cat else ""):
        return amount, 0.0
    toll = parse_toll(getattr(expense, "description", None), getattr(expense, "notes", None))
    if toll <= 0 or toll >= amount:
        return amount, 0.0
    return round(amount - toll, 2), toll


_PLAZA_ITEM_RE = re.compile(r"^\s*\d+\.\s*(.+?):\s*R\$\s*([\d.,]+)\s*$")


def parse_plaza_values(description: Optional[str], notes: Optional[str]) -> List[Tuple[str, float]]:
    """[(nome da praça, valor de ida)] a partir de "[Praças: 1. Nome: R$ 9,40; 2. ...]"."""
    out: List[Tuple[str, float]] = []
    for item in parse_toll_points(description, notes):
        m = _PLAZA_ITEM_RE.match(item)
        if not m:
            continue
        val = _parse_brl(m.group(2))
        if val is not None:
            out.append((m.group(1).strip(), round(val, 2)))
    return out


def plaza_value_memory(db, plaza_names: List[str], scan_limit: int = 400, max_age_days: int = 180) -> dict:
    """Último valor (> 0) lançado para cada praça, lido das despesas de quilometragem mais recentes
    de todos os colaboradores nos últimos meses (reprovadas não contam; tarifa reajusta todo ano). Chave: nome exato da praça."""
    # Nomes genéricos ("Praça de Pedágio 1", "... (Trecho pedagiado)") não identificam uma praça.
    wanted = {
        n.strip().lower(): n for n in plaza_names
        if n and n.strip()
        and not re.match(r"^\s*pra[cç]a de ped[aá]gio \d+\s*$", n, re.IGNORECASE)
        and "trecho pedagiado" not in n.lower()
    }
    if not wanted:
        return {}
    import models
    rows = (
        db.query(models.Expense.description, models.Expense.notes)
        .filter(models.Expense.notes.like("%[Praças:%"))
        .filter(models.Expense.status != models.ExpenseStatus.rejeitado)
        .filter(models.Expense.created_at >= datetime.utcnow() - timedelta(days=max_age_days))
        .order_by(models.Expense.created_at.desc())
        .limit(scan_limit)
        .all()
    )
    found: dict = {}
    for desc, notes in rows:
        for name, val in parse_plaza_values(desc, notes):
            key = name.lower()
            if key in wanted and wanted[key] not in found and val > 0:
                found[wanted[key]] = val
        if len(found) == len(wanted):
            break
    return found
