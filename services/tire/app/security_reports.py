"""Internal rendering for security reports from the assessment service."""

from __future__ import annotations

import asyncio
import hmac
import io
import os
from pathlib import Path
from typing import Annotated, Literal
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field, StringConstraints
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import LongTable, Paragraph, SimpleDocTemplate, Spacer, TableStyle

from app.llm_client import llm_client
from app.runtime_llm_config import runtime_llm_config


def authorize(token: Annotated[str, Header(alias="X-Internal-Service-Token")] = "") -> None:
    expected = os.environ.get("REPORT_RENDER_TOKEN", "")
    if not expected or not hmac.compare_digest(token.encode(), expected.encode()):
        raise HTTPException(403, "Internal report service authorization failed")


router = APIRouter(prefix="/internal/v1/security-reports", dependencies=[Depends(authorize)], include_in_schema=False)
Cell = Annotated[str, StringConstraints(max_length=1000)]
Locale = Literal["zh-CN", "en-US"]
FONT_PATH = Path(__file__).resolve().parent.parent / "reporters" / "fonts" / "tds-report-sans.ttf"
FONT_NAME = "ReportCJK" if FONT_PATH.is_file() else "STSong-Light"
pdfmetrics.registerFont(TTFont(FONT_NAME, str(FONT_PATH)) if FONT_PATH.is_file() else UnicodeCIDFont(FONT_NAME))


class Summary(BaseModel):
    locale: Locale
    summary: str = Field(max_length=500)


class Section(BaseModel):
    name: Cell
    columns: list[Cell] = Field(min_length=1, max_length=6)
    rows: list[list[Cell]] = Field(max_length=500)


class Document(Summary):
    title: Cell
    scope: Cell
    period: Cell
    sections: list[Section] = Field(max_length=8)


class PdfBody(BaseModel):
    document: Document
    narrative: str = Field(default="", max_length=3500)


@router.post("/summary")
async def summary(payload: Summary, request: Request):
    try:
        async with asyncio.timeout(7):
            settings = await runtime_llm_config.resolve(request, local_user_id=0)
            if not settings or not settings.get("configured"):
                return {"narrative": None}
            language = "Simplified Chinese" if payload.locale == "zh-CN" else "English"
            value = await llm_client.generate(
                f"Write a concise executive summary in {language}. Use only the given aggregate facts. "
                "Do not invent incidents, identities, totals or remediation outcomes.",
                payload.summary, max_tokens=220, temperature=0.1,
                api_key=settings["api_key"], model=settings["model"], base_url=settings["base_url"],
                source=settings.get("source", "platform"), fingerprint=settings.get("fingerprint", ""),
                allow_environment_fallback=False,
            )
            return {"narrative": value.strip()[:3500] if value else None}
    except (TimeoutError, ValueError, KeyError):
        return {"narrative": None}


def render_pdf(payload: PdfBody) -> bytes:
    body = payload.document
    fp = io.BytesIO()
    report = SimpleDocTemplate(fp, pagesize=A4, rightMargin=36, leftMargin=36,
                               topMargin=36, bottomMargin=42, title=body.title, pageCompression=1)
    normal = ParagraphStyle("Report body", fontName=FONT_NAME, fontSize=10, leading=15,
                            textColor=colors.HexColor("#142b42"), wordWrap="CJK")
    compact = ParagraphStyle("Evidence cell", parent=normal, fontSize=9, leading=13)
    heading = ParagraphStyle("Section", parent=normal, fontSize=13, leading=20, spaceBefore=11, spaceAfter=5,
                             keepWithNext=True)
    title = ParagraphStyle("Report title", parent=heading, fontSize=23, leading=30)

    def paragraph(content: str, style=normal):
        return Paragraph(escape(content).replace("\n", "<br/>"), style)

    flow = [paragraph(body.title, title), paragraph(body.scope), paragraph(body.period), Spacer(1, 12),
            paragraph(body.summary)]
    if payload.narrative:
        flow.extend([paragraph("管理摘要" if body.locale == "zh-CN" else "Executive summary", heading),
                     paragraph(payload.narrative)])
    for section in body.sections:
        if any(len(row) != len(section.columns) for row in section.rows):
            raise ValueError("Invalid security report table")
        flow.append(paragraph(section.name, heading))
        rows = [[paragraph(value, compact) for value in row] for row in [section.columns, *section.rows]]
        proportions = [0.55, 0.45] if len(section.columns) == 2 else [1 / len(section.columns)] * len(section.columns)
        table = LongTable(rows, colWidths=[report.width * width for width in proportions], repeatRows=1)
        table.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#eaf2f3")),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("LINEBELOW", (0, 0), (-1, -1), 0.35, colors.HexColor("#b5c7d5")),
        ]))
        flow.append(table)

    def page_number(canvas, document):
        canvas.saveState()
        canvas.setFont(FONT_NAME, 9)
        canvas.drawRightString(A4[0] - 36, 23, str(document.page))
        canvas.restoreState()

    report.build(flow, onFirstPage=page_number, onLaterPages=page_number)
    return fp.getvalue()


@router.post("/pdf")
def pdf(payload: PdfBody):
    return Response(render_pdf(payload), media_type="application/pdf")
