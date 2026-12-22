import * as fs from 'fs';
import * as path from 'path';

// Finds the environment variable an app's code reads its administrator
// password from (DEFAULT_ADMIN_PASSWORD, ADMIN_PASSWORD, SUPERUSER_PASSWORD…),
// so the platform can set it when the admin password is changed from the app
// page. Only names read through an env API count (process.env, os.environ,
// os.getenv, getenv, ENV[], env(), Deno.env.get, ${VAR} in compose/Docker
// files); a bare constant with the same name is not a setting.

const NAME = '([A-Z][A-Z0-9_]*(?:ADMIN|SUPERUSER|ROOT)[A-Z0-9_]*PASS(?:WORD)?[A-Z0-9_]*)';
const PATTERNS = [
  new RegExp(`process\\.env\\.${NAME}\\b`, 'g'),
  new RegExp(`process\\.env\\[['"\`]${NAME}['"\`]\\]`, 'g'),
  new RegExp(`os\\.environ(?:\\.get\\(|\\[)\\s*['"]${NAME}['"]`, 'g'),
  new RegExp(`(?:os\\.)?getenv\\(\\s*['"]${NAME}['"]`, 'g'),
  new RegExp(`ENV(?:\\.fetch\\(|\\[)\\s*['"]${NAME}['"]`, 'g'),
  new RegExp(`\\benv\\(\\s*['"]${NAME}['"]`, 'g'),
  new RegExp(`Deno\\.env\\.get\\(\\s*['"]${NAME}['"]`, 'g'),
  new RegExp(`\\$\\{${NAME}(?:[:?-][^}]*)?\\}`, 'g'),
  new RegExp(`^\\s*(?:ENV|ARG)\\s+${NAME}\\b`, 'gm'),
];

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage',
  'vendor', '.venv', 'venv', '__pycache__', 'public', 'static', 'assets',
]);
const EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.rb', '.php',
  '.go', '.java', '.kt', '.cs', '.rs', '.sh', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.env',
]);
const MAX_FILES = 3000;
const MAX_BYTES = 512 * 1024;

function wanted(file: string): boolean {
  const base = path.basename(file);
  return (
    EXTENSIONS.has(path.extname(base).toLowerCase()) ||
    base === 'Dockerfile' ||
    base.startsWith('.env')
  );
}

export function detectAdminPasswordEnvKey(root: string): string | null {
  const counts = new Map<string, number>();
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (seen >= MAX_FILES || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (seen >= MAX_FILES) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1);
        continue;
      }
      if (!e.isFile() || !wanted(full)) continue;
      seen += 1;
      let text: string;
      try {
        if (fs.statSync(full).size > MAX_BYTES) continue;
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      for (const re of PATTERNS) {
        re.lastIndex = 0;
        for (const m of text.matchAll(re)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
      }
    }
  };
  walk(root, 0);
  if (counts.size === 0) return null;
  // Most-referenced name wins; ties go to the shortest (the plain setting over
  // e.g. *_PASSWORD_FILE variants).
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
}
