import {
  File,
  FileJson,
  FileCode,
  FileText,
  FileImage,
  FileArchive,
  FileSpreadsheet,
  Settings,
  Terminal,
  Binary,
  Braces,
  ScrollText,
  Database,
  Code2,
  BookOpen,
  Hash,
  Coffee,
  Globe,
  FileKey,
} from 'lucide-react';

const EXT_MAP: Record<string, { icon: React.ElementType; color: string; label: string }> = {
  json: { icon: FileJson, color: 'text-warning', label: 'JSON' },
  js: { icon: FileCode, color: 'text-warning', label: 'JavaScript' },
  jsx: { icon: FileCode, color: 'text-info', label: 'JSX' },
  ts: { icon: FileCode, color: 'text-info', label: 'TypeScript' },
  tsx: { icon: FileCode, color: 'text-info', label: 'TSX' },
  py: { icon: Coffee, color: 'text-warning', label: 'Python' },
  java: { icon: Coffee, color: 'text-warning', label: 'Java' },
  rs: { icon: Code2, color: 'text-warning', label: 'Rust' },
  go: { icon: Code2, color: 'text-info', label: 'Go' },
  c: { icon: Code2, color: 'text-muted-foreground', label: 'C' },
  cpp: { icon: Code2, color: 'text-info', label: 'C++' },
  h: { icon: Code2, color: 'text-muted-foreground', label: 'Header' },
  cs: { icon: Code2, color: 'text-primary', label: 'C#' },
  php: { icon: Globe, color: 'text-info', label: 'PHP' },
  rb: { icon: Code2, color: 'text-danger', label: 'Ruby' },
  swift: { icon: Code2, color: 'text-warning', label: 'Swift' },
  kt: { icon: Code2, color: 'text-primary', label: 'Kotlin' },
  scala: { icon: Code2, color: 'text-danger', label: 'Scala' },
  yaml: { icon: Braces, color: 'text-success', label: 'YAML' },
  yml: { icon: Braces, color: 'text-success', label: 'YAML' },
  xml: { icon: FileCode, color: 'text-warning', label: 'XML' },
  html: { icon: Globe, color: 'text-warning', label: 'HTML' },
  htm: { icon: Globe, color: 'text-warning', label: 'HTML' },
  css: { icon: FileText, color: 'text-info', label: 'CSS' },
  scss: { icon: FileText, color: 'text-primary', label: 'SCSS' },
  sass: { icon: FileText, color: 'text-primary', label: 'Sass' },
  less: { icon: FileText, color: 'text-info', label: 'Less' },
  sh: { icon: Terminal, color: 'text-success', label: 'Shell' },
  bash: { icon: Terminal, color: 'text-success', label: 'Bash' },
  zsh: { icon: Terminal, color: 'text-success', label: 'Zsh' },
  ps1: { icon: Terminal, color: 'text-info', label: 'PowerShell' },
  bat: { icon: Terminal, color: 'text-success', label: 'Batch' },
  cmd: { icon: Terminal, color: 'text-success', label: 'CMD' },
  md: { icon: BookOpen, color: 'text-muted-foreground', label: 'Markdown' },
  markdown: { icon: BookOpen, color: 'text-muted-foreground', label: 'Markdown' },
  txt: { icon: FileText, color: 'text-muted-foreground', label: 'Text' },
  log: { icon: ScrollText, color: 'text-muted-foreground', label: 'Log' },
  csv: { icon: FileSpreadsheet, color: 'text-success', label: 'CSV' },
  tsv: { icon: FileSpreadsheet, color: 'text-success', label: 'TSV' },
  sql: { icon: Database, color: 'text-info', label: 'SQL' },
  db: { icon: Database, color: 'text-info', label: 'Database' },
  sqlite: { icon: Database, color: 'text-info', label: 'SQLite' },
  toml: { icon: Settings, color: 'text-muted-foreground', label: 'TOML' },
  ini: { icon: Settings, color: 'text-muted-foreground', label: 'INI' },
  cfg: { icon: Settings, color: 'text-muted-foreground', label: 'Config' },
  conf: { icon: Settings, color: 'text-muted-foreground', label: 'Config' },
  config: { icon: Settings, color: 'text-muted-foreground', label: 'Config' },
  properties: { icon: Settings, color: 'text-muted-foreground', label: 'Properties' },
  env: { icon: FileKey, color: 'text-success', label: 'Environment' },
  dockerfile: { icon: FileCode, color: 'text-info', label: 'Dockerfile' },
  jar: { icon: Coffee, color: 'text-danger', label: 'JAR' },
  war: { icon: Coffee, color: 'text-danger', label: 'WAR' },
  class: { icon: Binary, color: 'text-danger', label: 'Java Class' },
  pdf: { icon: FileText, color: 'text-danger', label: 'PDF' },
  zip: { icon: FileArchive, color: 'text-warning', label: 'ZIP' },
  tar: { icon: FileArchive, color: 'text-warning', label: 'TAR' },
  gz: { icon: FileArchive, color: 'text-warning', label: 'Gzip' },
  tgz: { icon: FileArchive, color: 'text-warning', label: 'TGZ' },
  rar: { icon: FileArchive, color: 'text-warning', label: 'RAR' },
  '7z': { icon: FileArchive, color: 'text-warning', label: '7z' },
  bz2: { icon: FileArchive, color: 'text-warning', label: 'Bzip2' },
  xz: { icon: FileArchive, color: 'text-warning', label: 'XZ' },
  png: { icon: FileImage, color: 'text-primary', label: 'PNG' },
  jpg: { icon: FileImage, color: 'text-primary', label: 'JPEG' },
  jpeg: { icon: FileImage, color: 'text-primary', label: 'JPEG' },
  gif: { icon: FileImage, color: 'text-primary', label: 'GIF' },
  svg: { icon: FileImage, color: 'text-primary', label: 'SVG' },
  webp: { icon: FileImage, color: 'text-primary', label: 'WebP' },
  ico: { icon: FileImage, color: 'text-primary', label: 'Icon' },
  bmp: { icon: FileImage, color: 'text-primary', label: 'BMP' },
  tiff: { icon: FileImage, color: 'text-primary', label: 'TIFF' },
  mp3: { icon: File, color: 'text-primary', label: 'MP3' },
  wav: { icon: File, color: 'text-primary', label: 'WAV' },
  ogg: { icon: File, color: 'text-primary', label: 'OGG' },
  mp4: { icon: File, color: 'text-primary', label: 'MP4' },
  avi: { icon: File, color: 'text-primary', label: 'AVI' },
  mov: { icon: File, color: 'text-primary', label: 'MOV' },
  webm: { icon: File, color: 'text-primary', label: 'WebM' },
  mkv: { icon: File, color: 'text-primary', label: 'MKV' },
  exe: { icon: Binary, color: 'text-info', label: 'Executable' },
  dll: { icon: Binary, color: 'text-info', label: 'DLL' },
  so: { icon: Binary, color: 'text-info', label: 'Shared Object' },
  dylib: { icon: Binary, color: 'text-info', label: 'Dynamic Library' },
  wasm: { icon: Binary, color: 'text-primary', label: 'WASM' },
  lock: { icon: Hash, color: 'text-muted-foreground', label: 'Lockfile' },
};

const BASENAME_MAP: Record<string, { icon: React.ElementType; color: string; label: string }> = {
  'dockerfile': { icon: FileCode, color: 'text-info', label: 'Dockerfile' },
  'makefile': { icon: Terminal, color: 'text-success', label: 'Makefile' },
  'docker-compose.yml': { icon: Braces, color: 'text-success', label: 'Compose' },
  'docker-compose.yaml': { icon: Braces, color: 'text-success', label: 'Compose' },
  'compose.yml': { icon: Braces, color: 'text-success', label: 'Compose' },
  'compose.yaml': { icon: Braces, color: 'text-success', label: 'Compose' },
};

export function getFileTypeInfo(name: string) {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) {
    return BASENAME_MAP['dockerfile'];
  }
  if (lower === 'makefile' || lower.startsWith('makefile.')) {
    return BASENAME_MAP['makefile'];
  }
  const base = lower.split('/').pop() ?? lower;
  if (BASENAME_MAP[base]) return BASENAME_MAP[base];
  if (lower.endsWith('.tar.gz')) {
    return { icon: FileArchive, color: 'text-warning', label: 'Tarball' };
  }
  if (lower.endsWith('.tgz')) {
    return { icon: FileArchive, color: 'text-warning', label: 'TGZ' };
  }
  const ext = lower.split('.').pop() ?? '';
  return EXT_MAP[ext] ?? { icon: File, color: 'text-muted-foreground', label: 'File' };
}

/** Lower-cased extension, or '' for a name without one. */
const extensionOf = (name: string) => {
  const lower = name.toLowerCase();
  return lower.includes('.') ? lower.split('.').pop() ?? '' : '';
};

/** `.md` / `.markdown` documents the editor can render as a preview (#449). */
export function isMarkdownFile(name: string): boolean {
  return extensionOf(name) === 'md' || extensionOf(name) === 'markdown';
}

/**
 * Known binary formats: the text editor would only show their bytes, so the
 * file manager offers Download instead of opening them (#419). Anything not
 * listed keeps the editor — server configs come in too many extensions for
 * an allow-list to be safe.
 */
const BINARY_EXTENSIONS = new Set([
  // Documents
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  // Executables and libraries
  'exe', 'dll', 'so', 'dylib', 'class', 'jar', 'war', 'wasm', 'bin', 'msi', 'deb', 'rpm', 'apk', 'dmg', 'pkg',
  // Images, audio, video
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tif', 'tiff', 'psd',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus',
  'mp4', 'avi', 'mov', 'mkv', 'webm', 'wmv', 'flv',
  // Databases
  'db', 'sqlite', 'sqlite3', 'mdb',
  // Archives that are not browsed inline
  'zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'bz2', 'xz', 'zst', 'lz4',
  // Disk images
  'iso', 'img',
]);

/** True when the file manager can show the file's contents as text. */
export function hasInlineTextPreview(name: string): boolean {
  return !BINARY_EXTENSIONS.has(extensionOf(name));
}
