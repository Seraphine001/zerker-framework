"""Build and query the local, subject-based Zerker knowledge index."""

import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3


ROOT = Path(__file__).resolve().parent
SUBJECTS = ROOT / "分类"
DATABASE = ROOT / "个人知识库.sqlite3"
HEADING = re.compile(r"^ {0,3}(#{1,3})\s+(.+?)\s*#*\s*$")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")


def sections(file):
    lines = file.read_text(encoding="utf-8-sig").splitlines()
    starts = []
    fence = ""
    for index, line in enumerate(lines):
        marker = FENCE.match(line)
        if marker:
            run, suffix = marker.groups()
            if not fence:
                fence = run
            elif run.startswith(fence) and not suffix.strip():
                fence = ""
            continue
        match = HEADING.match(line) if not fence else None
        if match:
            starts.append((index, match[2]))
    if not starts or starts[0][0] != 0:
        starts.insert(0, (0, file.stem))
    for position, (start, title) in enumerate(starts):
        end = starts[position + 1][0] if position + 1 < len(starts) else len(lines)
        content = "\n".join(lines[start:end]).strip()
        if content:
            yield start + 1, title, content


def index():
    subjects = sorted(folder for folder in SUBJECTS.iterdir() if folder.is_dir())
    if not subjects:
        raise ValueError("分类目录为空，索引未更新")
    if any(folder.resolve() != folder for folder in subjects):
        raise ValueError("分类目录必须存放在本知识库内")
    documents = [(folder.name, file) for folder in subjects for file in sorted(folder.rglob("*.md"))]
    rows = []
    for subject, file in documents:
        if file.resolve() != file or not file.is_file():
            raise ValueError(f"知识文件必须位于本目录内：{file}")
        source = file.relative_to(ROOT).as_posix()
        rows.extend((subject, source, line, title, body) for line, title, body in sections(file))
    names = sorted({folder.name for folder in subjects})
    with closing(sqlite3.connect(DATABASE, timeout=15)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version not in (0, 1):
            raise ValueError(f"索引版本不受支持：{version}")
        db.execute("CREATE TABLE IF NOT EXISTS subjects (name TEXT PRIMARY KEY)")
        db.execute("""
            CREATE TABLE IF NOT EXISTS sections (
                subject TEXT NOT NULL REFERENCES subjects(name),
                source TEXT NOT NULL,
                line INTEGER NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                PRIMARY KEY (source, line)
            )
        """)
        db.execute("CREATE INDEX IF NOT EXISTS by_subject ON sections(subject)")
        db.execute("DELETE FROM sections")
        db.execute("DELETE FROM subjects")
        db.executemany("INSERT INTO subjects VALUES (?)", ((name,) for name in names))
        db.executemany("INSERT INTO sections VALUES (?, ?, ?, ?, ?)", rows)
        db.execute("PRAGMA user_version = 1")
    return {"indexed_files": len(documents), "indexed_sections": len(rows), "subjects": names}


def query(args):
    with closing(sqlite3.connect(DATABASE.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        if args.action == "subjects":
            results = db.execute("""
                SELECT subjects.name AS subject, COUNT(sections.source) AS sections
                FROM subjects LEFT JOIN sections ON sections.subject = subjects.name
                GROUP BY subjects.name ORDER BY subjects.name
            """)
        elif args.action == "search":
            keyword = args.keyword.strip()
            if not keyword or not 1 <= args.limit <= 100:
                raise ValueError("请输入关键字，条数必须介于 1 到 100")
            results = db.execute("""
                SELECT subject, source, line, title FROM sections
                WHERE (? IS NULL OR subject = ?) AND instr(lower(body), lower(?)) > 0
                ORDER BY (instr(lower(title), lower(?)) > 0) DESC, source, line
                LIMIT ?
            """, (args.subject, args.subject, keyword, keyword, args.limit))
        else:
            results = db.execute("""
                SELECT subject, source, line, title, body FROM sections WHERE source = ? AND line = ?
            """, (args.source, args.line))
        return [dict(row) for row in results]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("index", help="重建 SQLite 索引")
    commands.add_parser("subjects", help="列出学科")
    search = commands.add_parser("search", help="按标题或正文搜索")
    search.add_argument("keyword")
    search.add_argument("--subject")
    search.add_argument("--limit", type=int, default=10)
    read = commands.add_parser("read", help="读取搜索结果中的一个小节")
    read.add_argument("source")
    read.add_argument("line", type=int)
    args = parser.parse_args()
    try:
        data = index() if args.action == "index" else query(args)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
