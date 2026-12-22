"""Tell a routine notice from the wording of a private item.

Used only for an item Todofy did not say the kind of. No model calls, account
state or external writes. Exact routine notice patterns are suppressors; risk
and uncertain-payment signals veto them. Unknown prose is not routine.
"""

from __future__ import annotations

import re

# These are conservative vetoes, not negative-keyword filters: even an ambiguous
# or negated risk mention is retained rather than assuming an alert is resolved.
_RISK = re.compile(
    "\\b(?:overdue|past[ -]due|delinquen\\w*|late "
    "fee|failed|failure|unsuccessful|declined|"
    "rejected|returned|reversed|unpaid|partial "
    "payment|insufficient|fraud\\w*|suspicious|"
    r"unauthori[sz]ed|unrecognized|unusual|security|breach|compromised|locked|"
    r"suspended|collections|dispute|error|alert|anomal\w*|unexpected charge|"
    "amount changed|amount increased|payment terms changed|rate "
    "increase|expired card|"
    r"card (?:has )?expired)\b|"
    "\\bpayment\\b.{0,25}\\bnot\\b.{0,15}\\b(?:successful|received|processe"
    "d|completed)\\b|"
    r"逾期|拖欠|滞纳|失败|未成功|未扣款|扣款未完成|退回|退票|拒付|撤销|冲正|未支付|未还清|未到账|部分还款|"
    r"部分付款|不足|欺诈|诈骗|盗刷|未经授权|不明交易|异常|安全|泄露|冻结|封锁|催收|争议|告警"
    r"|金额变化|金额变更|费用上涨|新增费用|付款要求变更|还款要求变更|卡片过期|信用卡过期|"
    r"银行卡过期|卡已过期|支付方式过期",
    re.I,
)
_PAYMENT_UNCERTAIN_OR_MANUAL = re.compile(
    r"\b(?:auto[ -]?pay|automatic payment)\b.{0,60}"
    "\\b(?:unknown|unclear|unconfirmed|unverified|not|off|disabled|cancelle"
    "d|canceled|uncertain)\\b|"
    r"\b(?:not|never)\b.{0,30}\b(?:auto[ -]?pay|automatic payment)\b|"
    "\\b(?:manual payment|pay manually|must pay|payment required|minimum "
    "payment required)\\b|"
    r"自动(?:扣款|还款|付款|缴费).{0,30}(?:未知|不明|未确认|未核实|是否|未开通|未启用|未设置|关闭|取消)|"
    r"(?:没有|未|尚未|不确定是否).{0,8}(?:开通|设置|启用|安排).{0,5}自动(?:扣款|还款|付款|缴费)|"
    r"手动(?:还款|付款|缴费)|(?:需|须|必须)自行(?:还款|付款|缴费)",
    re.I,
)
_AUTOPAY_CONFIRMED = re.compile(
    "\\bauto[ -]?pay\\s+(?:(?:is|has been)\\s+)?(?:enabled|active|scheduled"
    "|set up|confirmed)\\b|"
    "\\bautomatic payment\\s+(?:(?:is|has "
    "been)\\s+)?(?:scheduled|confirmed|set up)\\b|"
    r"(?:已|已经)(?:开通|设置|启用|安排)自动(?:扣款|还款|付款|缴费)|"
    r"自动(?:扣款|还款|付款|缴费)(?:已|已经)(?:开通|设置|启用|安排)",
    re.I,
)
_FINANCIAL_NOTICE = re.compile(
    "\\b(?:statement|bill|billing|invoice|payment|credit "
    "card)\\b|账单|对账单|还款提醒|缴费通知",
    re.I,
)
_STATEMENT_AVAILABLE = re.compile(
    "\\b(?:statement|e-statement)\\s+(?:(?:is|is now|now|has "
    "become)\\s+)?(?:available|ready)\\b|"
    r"(?:账单|对账单).{0,12}(?:已出|已生成|已就绪|可查看|可查阅|已可|已发布|可下载)",
    re.I,
)
_NON_ROUTINE_DOCUMENT = re.compile(
    r"\b(?:tax|irs|1099|w-?2|court|legal|lawsuit|witness|medical|diagnosis)\b|"
    r"报税|税务|税表|法院|诉讼|证词|医疗|诊断|医疗保险",
    re.I,
)
_COMPLICATION = re.compile(
    r"\b(?:but|however|except|problem|issue|warning|urgent|concern|changed|"
    "another account|another card|other account|other card|multiple "
    "accounts|multiple cards)\\b|"
    r"(?:card|account)\s+[a-z0-9-]+.{0,100}(?:card|account)\s+[a-z0-9-]+|"
    r"但是|不过|然而|问题|警告|紧急|变更|需要核对|需核实|另一张卡|其他账户|多个账户|多张卡",
    re.I | re.S,
)
_ACTION = re.compile(
    "\\b(?:due|deadline|rsvp|reply|respond|action required|review "
    "required|renewal required)\\b|"
    "\\b(?:ready for (?:pick[ -]?up|collection)|awaiting collection|please "
    "collect)\\b|"
    r"截止|到期|应还|待还|欠款|需回复|请回复|待确认|待处理|验收|确认会议|必须提交|待取件|请取件|请领取|待领取",
    re.I,
)


def is_routine(text: str) -> bool:
    """Whether the text is a narrow routine notice with nothing uncertain."""
    if (
        _RISK.search(text)
        or _PAYMENT_UNCERTAIN_OR_MANUAL.search(text)
        or _NON_ROUTINE_DOCUMENT.search(text)
        or _COMPLICATION.search(text)
    ):
        return False
    # A claimed scheduled autopay can make a bill routine, but never overrides
    # a failure, uncertain/manual payment, or non-routine document.
    if _AUTOPAY_CONFIRMED.search(text) and _FINANCIAL_NOTICE.search(text):
        return True
    # Merely making a statement available is not evidence of an obligation to
    # pay today. No autopay is assumed, and no payment is marked done.
    return bool(_STATEMENT_AVAILABLE.search(text)) and not _ACTION.search(text)
