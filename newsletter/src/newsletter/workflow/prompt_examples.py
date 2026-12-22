"""Synthetic examples for the writer and reviewer, never publication evidence.

Discovery and selection carry theirs in content-config/prompts/.
"""

from typing import Literal

import newsletter.types as types

NOTICE = (
    "以下是合成输入节选和完整JSON输出，仅演示字段及判断。"
    "事件、ID、URL和观察记录都不是本题证据；不要访问示例URL，"
    "不要把示例ID、URL或事实复制进实际结果。"
    "实际输出只使用当前story_id、可用引用和本轮真实来源观察。"
    "示例不代替必须进行的search/open，也不规定题材或篇幅。"
)


def writer(mode: Literal["brief", "deep"], repair: bool) -> types.Payload:
    """Show only the current brief, deep or repair output variant."""
    text = (
        "虚构渡轮开始接受现场购票。此前乘客必须预约，现在临时出行者"
        "也可直接买票；航线保持不变。"
    )
    paragraphs = [{"text": text, "citations": ["example-packet/source"]}]
    if mode == "deep" and not repair:
        paragraphs.append(
            {
                "text": (
                    "这次改变的是买票条件。预约要求原先排除了未提前登记"
                    "的乘客，现场购票开放了这部分出行机会。公告未报告"
                    "客流变化，不能据此断言运力或实际客流已经增长。"
                ),
                "citations": ["example-packet/source"],
            }
        )
    content = {
        "story_id": "example-story",
        "title": "虚构渡轮开放现场购票",
        "kind": "world",
        "paragraphs": paragraphs,
        "limitations": "公告未报告客流变化。",
        "recommended_reading": None,
        "chart": None,
    }
    signal = None
    if mode == "brief" and not repair:
        signal = {
            **content,
            "paragraphs": [
                {
                    "text": "虚构渡轮已允许现场购票，航线不变。",
                    "citations": ["example-packet/source"],
                }
            ],
        }
    example: types.Payload = {
        "notice": NOTICE,
        "input_excerpt": {
            "story_id": "example-story",
            "mode": mode,
            "available_citations": ["example-packet/source"],
            "source": {
                "url": "https://example.org/synthetic-ferry",
                "access_scope": "full_text",
                "excerpt": (
                    "虚构渡轮此前仅接受预约乘客，本次允许现场购票，"
                    "航线不变；未报告客流变化。"
                ),
            },
            "observed_web": {
                "searched": True,
                "opened": ["https://example.org/synthetic-ferry"],
            },
        },
        "output": {
            "content": content,
            "signal": signal,
            "supplemental_packets": [],
        },
    }
    if repair:
        example["input_excerpt"]["repair_untrusted"] = {
            "source_component": "body",
            "claim": "虚构渡轮新增航线。",
            "issue": "来源明确说航线不变，须改正该陈述。",
        }
    return example


REVIEW: types.Payload = {
    "notice": NOTICE,
    "input_excerpt": {
        "body_claim": "虚构渡轮新增航线。",
        "signal_claim": "虚构渡轮已允许现场购票。",
        "absent_components": ["reading", "chart"],
        "prior_verified_brief_untrusted": None,
        "available_citations": ["example-packet/source"],
        "source_excerpt": "虚构渡轮现允许现场购票，航线不变。",
        "observed_web": {
            "searched": True,
            "opened": ["https://example.org/synthetic-ferry"],
        },
    },
    "output": {
        "prior_withdrawal": None,
        "assessments": [
            {
                "component": "body",
                "status": "blocked",
                "findings": ["正文把购票方式变化误写为新增航线。"],
            },
            {"component": "reading", "status": "not_present", "findings": []},
            {"component": "chart", "status": "not_present", "findings": []},
            {"component": "signal", "status": "approved", "findings": []},
        ],
        "issues": [
            {
                "component": "body",
                "claim": "虚构渡轮新增航线。",
                "reason": "来源明确说航线不变，只改变购票方式。",
                "evidence": ["example-packet/source"],
                "action": "correct",
            }
        ],
    },
}
