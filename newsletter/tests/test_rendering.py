"""Offline rendering fixtures; SAMPLE_* may also be used for screenshot QA."""

import base64
import copy
import hashlib
import json

import pytest

import newsletter.adapters as adapters
import newsletter.contracts as contracts
import newsletter.rendering as newsletter_rendering
import newsletter.todofy as todofy
import tests.support.notion_content as notion_content
import tests.support.rendering as rendering


def test_safe_static_email_and_plain_text_sources():
    result = rendering.render_edition(
        rendering.SAMPLE_DRAFT,
        rendering.SAMPLE_PACKETS,
        "2026-09-05",
        figures=[rendering.SAMPLE_FIGURE],
    )
    parsed = rendering.ParsedEmail(result["html"])
    assert not {"script", "svg", "details", "summary", "iframe"}.intersection(
        parsed.tags
    )
    assert not parsed.images
    for point in rendering.SAMPLE_FIGURE["chart"]["points"]:
        assert point["label"] in "".join(parsed.text)
        assert point["label"] in result["text"]
    assert "[1] 模拟调查：工具使用与流程变化" in result["text"]
    assert "https://example.org/research/methods" in result["text"]
    assert result["html"].count("研究介绍") == 1
    assert "如果今天只读一篇" not in result["html"]
    assert "试刊样张 · 模拟材料，非真实新闻" in result["html"]


def test_render_does_not_mutate_inputs_and_is_byte_deterministic():
    draft, packets = (
        copy.deepcopy(rendering.SAMPLE_DRAFT),
        copy.deepcopy(rendering.SAMPLE_PACKETS),
    )
    first = rendering.render_edition(draft, packets, "2026-09-05")
    second = rendering.render_edition(draft, packets, "2026-09-05")
    assert first == second
    assert (
        draft == rendering.SAMPLE_DRAFT and packets == rendering.SAMPLE_PACKETS
    )
    payload = {key: first[key] for key in ("html", "text", "chart_png")}
    canonical = json.dumps(
        payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode()
    assert hashlib.sha256(canonical).hexdigest() == first["render_hash"]


@pytest.mark.parametrize("with_chart", [False, True])
def test_legacy_frozen_artifacts_never_use_the_current_template(
    monkeypatch, with_chart
):
    # A synthetic old-format payload: no current renderer is used to build it.
    png = notion_content.PNG if with_chart else b""
    rendered = {
        "html": "<p>离线旧版样张</p>"
        + ('<img src="cid:newsletter-chart" alt="旧图">' if png else ""),
        "text": "离线旧版样张\n",
        "chart_png": base64.b64encode(png).decode("ascii"),
    }
    rendered["render_hash"] = contracts.content_hash(rendered)
    rendered["renderer_version"] = "python-editorial/5"
    edition = {"draft": {"subject": "离线旧版样张"}, "rendered": rendered}
    original = copy.deepcopy(edition)

    def fail_rerender(*args, **kwargs):
        pytest.fail(
            "frozen delivery must not rerender an earlier approved edition"
        )

    monkeypatch.setattr("newsletter.rendering.render_edition", fail_rerender)
    assert adapters._frozen(edition) == (
        "离线旧版样张",
        rendered["html"],
        rendered["text"],
        png,
    )
    assert edition == original


def test_reading_support_is_numbered_without_adding_primary_reading_links():
    draft, packets = (
        copy.deepcopy(rendering.SAMPLE_DRAFT),
        copy.deepcopy(rendering.SAMPLE_PACKETS),
    )
    packets[0]["content"]["sources"].append(
        {
            "id": "journal",
            "title": "模拟期刊收录记录",
            "url": "https://example.org/journal",
            "excerpt": "模拟收录信息，非真实新闻。",
            "access_scope": "metadata",
        }
    )
    original = rendering.render_edition(draft, packets, "2026-09-05")
    draft["recommended_reading"]["supporting_citations"] = [
        "sample-packet/journal"
    ]
    rendered = rendering.render_edition(draft, packets, "2026-09-05")
    assert rendered["render_hash"] != original["render_hash"]
    assert "补充证据：[3]" in rendered["html"]
    assert "补充证据：[3]" in rendered["text"]
    assert "[3] 模拟期刊收录记录" in rendered["text"]
    assert rendered["html"].count('href="https://example.org/journal"') == 1
    reading_card = (
        rendered["html"].split("研究介绍", 1)[1].split("来源与核对", 1)[0]
    )
    assert reading_card.count("href=") == 1
    assert "原文与方法 [2]" in reading_card
    assert rendering.render_edition(draft, packets, "2026-09-05") == rendered


def test_edition_context_numbers_references_exactly_as_the_email():
    draft, packets = (
        copy.deepcopy(rendering.SAMPLE_DRAFT),
        copy.deepcopy(rendering.SAMPLE_PACKETS),
    )
    packets[0]["content"]["sources"].append(
        {
            "id": "journal",
            "title": "模拟期刊收录记录",
            "url": "https://example.org/journal",
            "excerpt": "模拟收录信息，非真实新闻。",
            "access_scope": "metadata",
        }
    )
    draft["recommended_reading"]["supporting_citations"] = [
        "sample-packet/journal"
    ]
    before = (copy.deepcopy(draft), copy.deepcopy(packets))
    edition = newsletter_rendering.edition_context(draft, packets)
    assert (draft, packets) == before
    assert edition == newsletter_rendering.edition_context(draft, packets)
    references = edition["references"]
    assert [ref["number"] for ref in references] == [1, 2, 3]
    text = rendering.render_edition(draft, packets, "2026-09-05")["text"]
    listed = text.split("来源与核对\n", 1)[1]
    for ref in references:
        assert f"[{ref['number']}] {ref['title']}\n{ref['url']}" in listed
    for section in edition["sections"]:
        for paragraph in section["paragraphs"]:
            markers = "".join(
                f"[{ref['number']}]" for ref in paragraph["references"]
            )
            assert paragraph["text"] + markers in text
    reading = edition["reading"]
    assert f"原文与方法 [{reading['reference']['number']}]" in text
    assert [ref["number"] for ref in reading["supporting_references"]] == [3]
    # Pure: no image bytes, template or usage footer in the shared context.
    assert set(edition) == {
        "draft",
        "packets",
        "sections",
        "chart",
        "reading",
        "references",
    }


def small_chart(**changes):
    return {
        **copy.deepcopy(rendering.SAMPLE_CHART),
        "question": "虚构两组相差一倍",
        "unit": "%",
        "caption": "仅供测试。",
        "limitations": "",
        "points": [
            {
                "label": label,
                "decimal_value": value,
                "citations": ["sample-packet/survey"],
            }
            for label, value in (("甲组", "20"), ("乙组", "10"))
        ],
        **changes,
    }


def test_a_story_chart_is_measured_inside_its_own_section():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    figures = [{"section": 1, "chart": small_chart()}]
    before = copy.deepcopy(figures)
    edition = newsletter_rendering.edition_context(
        draft, rendering.SAMPLE_PACKETS, figures
    )
    assert figures == before
    first, second = edition["sections"][:2]
    assert first["figure"] is None
    assert [row["value"] for row in second["figure"]["rows"]] == ["20%", "10%"]
    assert second["figure"]["sources"] == [
        {"name": "example.org", "url": "https://example.org/research/adoption"}
    ]
    rendered = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05", figures=figures
    )
    assert rendered["chart_png"] == ""
    text = rendered["text"]
    assert text.index(second["heading"]) < text.index("图：虚构两组相差一倍")
    assert "  甲组：20%\n  乙组：10%\n  仅供测试。" in text


def test_a_frozen_chart_that_no_longer_draws_never_blocks_the_issue():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    chart = small_chart(question="长" * 61)
    rendered = rendering.render_edition(
        draft,
        rendering.SAMPLE_PACKETS,
        "2026-09-05",
        figures=[{"section": 0, "chart": chart}],
    )
    assert "图：" not in rendered["text"]
    assert draft["sections"][0]["heading"] in rendered["text"]


def test_sections_name_their_subject_once_and_link_each_source_by_site():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    section = draft["sections"][0]
    section["paragraphs"][0]["citations"] = [
        "sample-packet/survey",
        "sample-packet/methods",
        "sample-packet/survey",
    ]
    kinds = ("ai_ml", "ai_ml", "ai_ml", "economy")
    draft["sections"] = [{**section, "kind": kind} for kind in kinds]
    edition = newsletter_rendering.edition_context(
        draft, rendering.SAMPLE_PACKETS
    )
    groups = [section["group"] for section in edition["sections"]]
    assert groups == ["头条", "AI", "", "经济与产业"]
    assert [link["name"] for link in edition["sections"][0]["sources"]] == [
        "example.org",
        "example.org (2)",
    ]


def test_personal_titles_split_into_a_margin_label_text_and_chips():
    items = [
        {"rank": 1, "title": "12:30｜虚构餐厅午餐", "detail": "虚构路 1 号"},
        {"rank": 2, "title": "授权｜●甲银行　○丁网站", "detail": "凌晨"},
        {"rank": 3, "title": "没有标签的一条", "detail": "说明"},
    ]
    split = newsletter_rendering.personal_rows(items)
    assert split["coming"] == []
    rows = split["rows"]
    assert [(row["lead"], row["title"]) for row in rows] == [
        ("12:30", "虚构餐厅午餐"),
        ("授权", ""),
        ("", "没有标签的一条"),
    ]
    assert [row["chips"] for row in rows] == [
        [],
        [
            {"text": "●甲银行", "open": False},
            {"text": "○丁网站", "open": True},
        ],
        [],
    ]


def test_edition_context_without_chart_or_reading_and_unknown_citation():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft.pop("recommended_reading")
    edition = newsletter_rendering.edition_context(
        draft, rendering.SAMPLE_PACKETS
    )
    assert edition["chart"] is None and edition["reading"] is None
    draft["sections"][0]["paragraphs"][0]["citations"] = ["unknown/source"]
    with pytest.raises(ValueError, match="UNKNOWN_CITATION"):
        newsletter_rendering.edition_context(draft, rendering.SAMPLE_PACKETS)


def test_html_injection_is_text_not_markup():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    attack = '<img src="x" onerror="alert(1)"> & <script>alert(2)</script>'
    draft["title"] = attack
    draft["sections"][0]["paragraphs"][0]["text"] = attack
    result = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    parsed = rendering.ParsedEmail(result["html"])
    assert "script" not in parsed.tags and not parsed.images
    assert "&lt;script&gt;" in result["html"]
    assert attack in result["text"]


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "http://127.0.0.1/private",
        "http://localhost/private",
        "https://user:secret@example.org/",
        "https://example.org/\r\nInjected: header",
        "//example.org/path",
    ],
)
def test_unsafe_source_url_rejected(url):
    packets = copy.deepcopy(rendering.SAMPLE_PACKETS)
    packets[0]["content"]["sources"][0]["url"] = url
    with pytest.raises(contracts.ContractError, match="public HTTP"):
        rendering.render_edition(
            copy.deepcopy(rendering.SAMPLE_DRAFT), packets, "2026-09-05"
        )


def test_unknown_citation_rejected():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft["sections"][0]["paragraphs"][0]["citations"] = ["unknown/source"]
    with pytest.raises(contracts.ContractError, match="Citation"):
        rendering.render_edition(draft, rendering.SAMPLE_PACKETS, "2026-09-05")


def test_the_one_chart_of_an_old_issue_is_read_but_never_drawn_again():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft["chart"] = copy.deepcopy(rendering.SAMPLE_CHART)
    edition = newsletter_rendering.edition_context(
        draft, rendering.SAMPLE_PACKETS
    )
    last = edition["chart"]["rows"][-1]
    assert (last["value"], last["missing_reason"]) == (None, "尚未公布")
    with pytest.raises(ValueError, match="figures"):
        rendering.render_edition(draft, rendering.SAMPLE_PACKETS, "2026-09-05")


def test_without_chart_or_reading_is_valid_and_no_fixture_claim_without_flag():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft.pop("recommended_reading")
    packets = copy.deepcopy(rendering.SAMPLE_PACKETS)
    packets[0]["is_fixture"] = False
    result = rendering.render_edition(draft, packets, "2026-09-05")
    assert result["chart_png"] == ""
    assert not rendering.ParsedEmail(result["html"]).images
    assert "研究介绍" not in result["html"]
    assert "试刊样张 · 模拟材料，非真实新闻" not in result["html"]


def test_optional_protojson_defaults_are_rendered_consistently():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft.pop("introduction")
    draft.pop("limitations")
    absent = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    draft.update(introduction=None, limitations=None)
    nulls = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    assert absent == nulls
    assert "None" not in nulls["html"]


def test_source_title_and_query_attribute_are_escaped():
    packets = copy.deepcopy(rendering.SAMPLE_PACKETS)
    packets[0]["content"]["sources"][0]["title"] = (
        '<b onclick="alert(1)">来源</b>'
    )
    packets[0]["content"]["sources"][0]["url"] = (
        'https://example.org/?q="quoted"&x=1'
    )
    rendered = rendering.render_edition(
        copy.deepcopy(rendering.SAMPLE_DRAFT), packets, "2026-09-05"
    )
    parsed = rendering.ParsedEmail(rendered["html"])
    assert "b" not in parsed.tags
    assert 'https://example.org/?q="quoted"&x=1' in parsed.links
    assert "&lt;b" in rendered["html"]


def test_research_card_paragraphs_preserve_plain_text_and_escape_markup():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    attack = '<script>alert(1)</script> & <img src="x" onerror="alert(2)">'
    first = "问题：这份模拟研究测了什么？\n方法：比较两个测试组。"
    second = "结果与边界：" + attack
    third = "意义：只验证离线排版，不是真实发现。"
    reason = first + "\r\n \t\r\n" + second + "\n\n" + third
    draft["recommended_reading"]["reason"] = reason
    result = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    card = (
        result["html"]
        .split('class="reading-panel"', 1)[1]
        .split("</table>", 1)[0]
    )
    parsed = rendering.ParsedEmail(card)
    assert not {"script", "img", "details", "summary"}.intersection(parsed.tags)
    assert card.count('class="body-copy ink"') == 3
    assert "方法：比较两个测试组。" in card and "<br>" in card
    assert attack in "".join(parsed.text)
    assert "&lt;script&gt;" in card
    assert reason in result["text"]
    assert card.index(third) < card.index("原文与方法")


def test_research_card_keeps_full_contract_length_without_silent_truncation():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    reason = "研" * 1000
    draft["recommended_reading"]["reason"] = reason
    result = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    assert reason in result["html"] and reason in result["text"]
    draft["recommended_reading"]["reason"] += "究"
    with pytest.raises(
        contracts.ContractError,
        match=r"recommended_reading\.reason exceeds its length limit",
    ):
        rendering.render_edition(draft, rendering.SAMPLE_PACKETS, "2026-09-05")


def test_eight_topics_have_independent_titles_bodies_and_local_boundaries():
    kinds = [
        ("ai_ml", "AI / ML 进展"),
        ("science", "科学进展"),
        ("economy", "经济与产业"),
        ("technology", "技术与工程"),
        ("health", "健康与公共卫生"),
        ("world", "世界简报"),
        ("feature", "研究与进展"),
        ("context", "背景与观察"),
    ]
    draft = {
        "title": "分类排版离线样张",
        "subject": "分类排版离线样张",
        "introduction": "模拟数据，仅验证邮件排版。",
        "sections": [
            {
                "kind": kind,
                "heading": f"第{index}题：已经审阅的完整标题",
                "paragraphs": [
                    {
                        "text": f"第{index}题的完整已审段落{part}。",
                        "citations": ["sample-packet/methods"],
                    }
                    for part in range(1, 3)
                ],
                "limitations": f"第{index}题的独立边界，不属于下一题。",
            }
            for index, (kind, _) in enumerate(kinds, 1)
        ],
    }
    frozen = copy.deepcopy(draft)
    rendered = rendering.render_edition(
        draft,
        rendering.SAMPLE_PACKETS,
        "2026-09-05",
        personal_digest=todofy.unavailable_digest(),
    )
    panels = rendered["html"].split('class="story-panel"')[1:]
    assert len(panels) == 8
    for index, ((_, label), section, panel) in enumerate(
        zip(kinds, draft["sections"], panels, strict=True), 1
    ):
        assert label in panel
        assert f">{section['heading']}</h2>" in panel
        assert "font-weight:700" in panel
        assert section["limitations"] in panel
        assert 'class="story-note"' in panel
        for paragraph in section["paragraphs"]:
            assert paragraph["text"] in panel
        assert panel.index(section["paragraphs"][-1]["text"]) < panel.index(
            section["limitations"]
        )
        assert f"{label}｜{section['heading']}" in rendered["text"]
        assert rendered["html"].count(section["heading"]) == 1
        if index < 8:
            assert draft["sections"][index]["limitations"] not in panel
    assert "今日简讯" not in rendered["html"]
    assert (
        "今日深读" not in rendered["html"]
    )  # The category cannot imply a brief is a deep dive.
    assert rendered["chart_png"] == ""
    assert not rendering.ParsedEmail(
        rendered["html"]
    ).images  # No invented chart when no approved data exists.
    assert rendered["html"].index("TODOFY / 与你有关") > rendered["html"].index(
        draft["sections"][-1]["limitations"]
    )
    assert rendered["text"].index("TODOFY / 与你有关") < rendered["text"].index(
        draft["sections"][0]["heading"]
    )
    assert draft == frozen
    assert (
        rendering.render_edition(
            draft,
            rendering.SAMPLE_PACKETS,
            "2026-09-05",
            personal_digest=todofy.unavailable_digest(),
        )
        == rendered
    )


def test_topic_boundary_preserves_newlines_and_escapes_markup():
    draft = copy.deepcopy(rendering.SAMPLE_DRAFT)
    draft.pop("recommended_reading")
    draft["sections"] = [
        {
            "kind": "feature",
            "heading": "原样标题，不按字面猜分类",
            "paragraphs": [
                {
                    "text": "段落首行不是另一个标题。\n第二行仍属正文。",
                    "citations": ["sample-packet/methods"],
                }
            ],
            "limitations": "第一条限制。\n第二条限制 <b>不是HTML</b>。",
        }
    ]
    rendered = rendering.render_edition(
        draft, rendering.SAMPLE_PACKETS, "2026-09-05"
    )
    assert "研究与进展" in rendered["html"]
    assert (
        "第一条限制。<br>第二条限制 &lt;b&gt;不是HTML&lt;/b&gt;。"
        in rendered["html"]
    )
    assert "段落首行不是另一个标题。<br>第二行仍属正文。" in rendered["html"]
    assert "<h2" in rendered["html"] and "font-size:27px" in rendered["html"]
    assert "<b>不是HTML</b>" not in rendered["html"]
    assert draft["sections"][0]["limitations"] in rendered["text"]
