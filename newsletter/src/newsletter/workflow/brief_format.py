"""The short form of a brief: one flowing paragraph that stands alone.

It says what happened, why, and what follows, without announcing the parts.
"""

import newsletter.types as types

PARAGRAPHS = 1
# The guidance asks for 90 to 130 characters. Past this bound the brief goes
# back for its one repair, and the approved signal stands in if that misses
# too, so only an outlier may cross it.
MAX_CHARS = 160

GUIDANCE = (
    "brief只写一段，约90至130字、三到五句，像跟朋友讲一条新闻：先说"
    "谁做了什么，顺着讲原来是什么情况、为什么现在变，最后落到会影响谁或"
    "接下来看什么。\n"
    "这几层意思要自然连成一段话，不写“是什么”“为什么”“怎么样”"
    "“背景是”“值得注意的是”这类提示语，也不必平均用力："
    "哪一层没什么可说就一笔带过。\n"
    f"超过{MAX_CHARS}字会退回重写；标题约20字，写出具体变化，"
    "正文第一句不重复标题。"
    "只留一两个最关键的数字，其余能用图讲的留给图。"
    "来源没有说明原因或影响时不推测。\n"
)


def too_long(content: types.Payload) -> bool:
    """Whether a brief's body is past the length worth a repair."""
    total = sum(len(part["text"]) for part in content["paragraphs"])
    return total > MAX_CHARS
