"""Build the downloadable StockGame player kit from the public sources."""
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

public = Path(__file__).resolve().parents[1] / "remaster/apps/web/public/agents"
members = ("SKILL.md", "stockgame-mcp.mjs", "game-client.mjs", "compare.mjs", "roster.example.json")


def build():
    with NamedTemporaryFile(dir=public, prefix=".agent-kit-", delete=False) as stream:
        temp = Path(stream.name)
    try:
        with ZipFile(temp, "w") as archive:
            for name in members:
                info = ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                info.compress_type = ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                source = (public / name).read_bytes().replace(b"\r\n", b"\n")
                archive.writestr(info, source)
        temp.replace(public / "stockgame-agent.zip")
    finally:
        temp.unlink(missing_ok=True)


if __name__ == "__main__":
    build()
