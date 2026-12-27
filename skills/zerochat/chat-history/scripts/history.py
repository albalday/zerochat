"""Consulta el historial de ZeroChat de todos los proyectos."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3

PAGE = 20
CHARS = 2000

PROJECT = "coalesce(nullif(json_extract(c.extra_json, '$.project'), ''), 'general')"
SCOPE = f"""
FROM conversations c
WHERE (:project IS NULL OR {PROJECT} = :project)
  AND (:agent IS NULL OR json_extract(c.extra_json, '$.agent') = :agent)
"""
HEADERS = f"""
SELECT c.id, c.title, c.updated_at, c.message_count, {PROJECT} AS project,
       json_extract(c.extra_json, '$.agent') AS agent
""" + SCOPE + """
  AND (:q IS NULL OR matches(c.title) OR EXISTS (
       SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND matches(m.content)
  ))
ORDER BY c.updated_at DESC, c.id
"""
DIALOGUE = """
SELECT position, role, content FROM messages
WHERE conversation_id = :id
ORDER BY position
"""


def encode(row):
    return json.dumps(row, ensure_ascii=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--search', type=str.strip)
    mode.add_argument('--read', dest='id')
    parser.add_argument('--project', help='Ruta del proyecto o general')
    parser.add_argument('--agent')
    parser.add_argument('--offset', type=int, default=0)
    parser.add_argument('--char', type=int, default=0)
    parser.add_argument('--export', type=Path, help='Diálogo en JSONL en un fichero nuevo')
    args = parser.parse_args()
    if '' in (args.search, args.id, args.agent, args.project):
        parser.error('Se requiere un valor no vacío')
    if min(args.offset, args.char) < 0 or (args.char and not args.id):
        parser.error('Usa índices no negativos y --char solo con --read')
    if args.export and (not args.id or args.offset or args.char):
        parser.error('--export requiere --read sin paginación')
    base = Path(os.getenv('ZEROCHAT_DATA_DIR', '').strip() or '~/zerochat').expanduser().resolve()
    project = args.project
    if project not in (None, 'general'):
        path = Path(project).expanduser().resolve()
        project = 'general' if path == (base / 'general').resolve() else path.as_posix()
    uri = (base / 'storage' / 'zerochat.db').as_uri() + '?mode=ro'
    needle = (args.search or '').casefold()
    params = dict(project=project, agent=args.agent, q=args.search, id=args.id, offset=args.offset)
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        db.create_function('matches', 1, lambda value: needle in value.casefold())
        if args.id and not db.execute('SELECT 1 ' + SCOPE + ' AND c.id=:id', params).fetchone():
            parser.error('Conversación no encontrada en este ámbito')
        if args.export:
            with open(args.export, 'x', encoding='utf-8', opener=lambda path, flags: os.open(path, flags, 0o600)) as output:
                for row in db.execute(DIALOGUE, params):
                    print(encode(dict(row)), file=output)
            return
        sql = DIALOGUE if args.id else HEADERS
        params['limit'] = PAGE + 1
        rows = db.execute(sql + ' LIMIT :limit OFFSET :offset', params)
        for index, row in enumerate(rows):
            if index == PAGE:
                print(encode(dict(next_offset=args.offset + PAGE)))
                return
            item = dict(row)
            if args.id:
                start = args.char if index == 0 else 0
                end = start + CHARS
                if len(item['content']) > end:
                    item['next_char'] = end
                item['content'] = item['content'][start:end]
            print(encode(item))
        print(encode(dict(next_offset=None)))


if __name__ == '__main__':
    try:
        main()
    except (OSError, sqlite3.Error, OverflowError) as error:
        raise SystemExit(str(error)) from error
