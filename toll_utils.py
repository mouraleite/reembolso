"""Utilitários para separar o pedágio do valor de quilometragem.

O pedágio é lançado junto com a quilometragem (mesma despesa, valor somado),
e fica registrado no texto das observações/descrição como "Pedágio: R$ 20,00".
Estas funções extraem esse valor para que painéis e relatórios mostrem
Quilometragem e Pedágio separados, sem alterar a despesa gravada.
"""
import re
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
