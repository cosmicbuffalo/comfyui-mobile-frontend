from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_notices_cover_the_css_reset_license():
    notices = (ROOT / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8")
    assert "## tailwindcss " in notices
    assert "Tailwind Labs" in notices
    # The generator names it explicitly, since no JavaScript source map does.
    assert "tailwindcss" in (ROOT / "scripts" / "third-party-notices.mjs").read_text(encoding="utf-8")
