"""Parse every application Python module, including imports used only at runtime."""
import ast
from pathlib import Path

root = Path(__file__).resolve().parent.parent / 'BE'
paths = [path for path in root.rglob('*.py') if not any(part in {'.venv', '__pycache__'} for part in path.parts)]
for path in paths:
    ast.parse(path.read_text(encoding='utf-8-sig'), filename=str(path))
print(f'Python syntax checked: {len(paths)} application files.')
