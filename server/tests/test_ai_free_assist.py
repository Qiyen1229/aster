"""測試新增的 6 項免費（cost=0）AI 輔助任務驗證邏輯與計費設定。"""
from __future__ import annotations

from app.service import ai_tasks


NEW_FREE_KINDS = (
    "map_columns",
    "normalize_merchants",
    "invoice_classify",
    "suggest_rules",
    "inbox_opinion",
    "reconcile_explain",
)


def test_new_ai_tasks_are_free_and_have_max_tokens():
    for kind in NEW_FREE_KINDS:
        assert ai_tasks.COST[kind] == 0
        assert ai_tasks.MAX_TOKENS[kind] >= 400


def test_v_map_columns_filters_invalid_keys_and_duplicate_indices():
    res = ai_tasks.v_map_columns(
        {"mapping": {"date": 0, "amount": 2, "bogus": 1, "note": 2, "merchant": True, "currency": 9}},
        col_count=4,
    )
    assert res == {"mapping": {"date": 0, "amount": 2}}


def test_v_normalize_merchants_keeps_only_allowed_changed_items():
    raw = ["統一超商信義門市", "全聯"]
    res = ai_tasks.v_normalize_merchants(
        {
            "items": [
                {"raw": "統一超商信義門市", "alias": "7-ELEVEN"},
                {"raw": "統一超商信義門市", "alias": "重複"},
                {"raw": "全聯", "alias": "全聯"},
                {"raw": "不在名單", "alias": "忽略"},
            ]
        },
        raw,
    )
    assert res == {"items": [{"raw": "統一超商信義門市", "alias": "7-ELEVEN"}]}


def test_v_invoice_classify_drops_splits_when_sum_mismatch():
    cats = ["餐飲", "日用品"]
    ok = ai_tasks.v_invoice_classify(
        {
            "summary": "貓砂與便當",
            "category": "日用品",
            "splits": [
                {"note": "貓砂", "amount": 200, "category": "日用品"},
                {"note": "便當", "amount": 100, "category": "餐飲"},
            ],
        },
        cats,
        total=300,
    )
    assert ok["category"] == "日用品"
    assert len(ok["splits"]) == 2

    bad = ai_tasks.v_invoice_classify(
        {
            "summary": "貓砂與便當",
            "category": "不存在的分類",
            "splits": [
                {"note": "貓砂", "amount": 200, "category": "日用品"},
                {"note": "便當", "amount": 50, "category": "餐飲"},
            ],
        },
        cats,
        total=300,
    )
    assert bad["category"] is None
    assert bad["splits"] == []


def test_v_suggest_rules_filters_to_allowed_categories_and_dedupes():
    res = ai_tasks.v_suggest_rules(
        {
            "items": [
                {"keyword": "路易莎", "exclude_keyword": "儲值", "category": "咖啡", "kind": "expense", "reason": "常修正為咖啡"},
                {"keyword": "路易莎", "category": "餐飲", "kind": "expense", "reason": "重複"},
                {"keyword": "x", "category": "咖啡", "kind": "expense", "reason": "太短"},
                {"keyword": "未知店", "category": "非法分類", "kind": "expense", "reason": "非法"},
            ]
        },
        ["咖啡", "餐飲"],
    )
    assert res == {
        "items": [
            {"keyword": "路易莎", "exclude_keyword": "儲值", "category": "咖啡", "kind": "expense", "reason": "常修正為咖啡"}
        ]
    }


def test_v_inbox_opinion_and_reconcile_explain():
    op = ai_tasks.v_inbox_opinion(
        {
            "items": [
                {"index": 0, "verdict": "skip_promo", "reason": "點數回饋預告，非扣款", "confidence": "high"},
                {"index": 99, "verdict": "book", "reason": "越界", "confidence": "low"},
                {"index": 1, "verdict": "invalid", "reason": "非法", "confidence": "low"},
            ]
        },
        {0, 1},
    )
    assert op == {"items": [{"index": 0, "verdict": "skip_promo", "reason": "點數回饋預告，非扣款", "confidence": "high"}]}

    rec = ai_tasks.v_reconcile_explain(
        {
            "summary": "差額可能來自一筆未入帳手續費",
            "causes": [
                {"title": "跨國手續費", "detail": "帳單多出 45 元", "action": "補記手續費"},
                {"title": "", "detail": "", "action": ""},
            ],
        }
    )
    assert rec["summary"] == "差額可能來自一筆未入帳手續費"
    assert len(rec["causes"]) == 1
