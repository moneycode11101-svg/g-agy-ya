import React from 'react';

const glyphs = {
  cube: <path d="M12 2 21 7v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10" />,
  nib: <><path d="M3 21 6 9l9-5 5 5-5 9zM3 21l7-7M12 6l6 6" /><circle cx="11" cy="13" r="1.5" /></>,
  flask: <path d="M8 3h8M10 3v6L4 19q-1 2 2 2h12q3 0 2-2L14 9V3M7 14h10" />,
  compass: <><circle cx="12" cy="12" r="9.5" /><path d="m17 7-3 7-7 3 3-7z" /></>,
  terminal: <><rect x="2" y="4" width="20" height="16" rx="3" /><path d="m6 9 3 3-3 3m6 0h5" /></>,
  code: <path d="m7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16" />,
  layers: <path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" />,
};

export type WorkspaceIconKey = keyof typeof glyphs;
const keys = Object.keys(glyphs) as WorkspaceIconKey[];
const rules: [RegExp, WorkspaceIconKey][] = [
  [/ml|core|engine|rust|cpp|d4/, 'cube'],
  [/writ|doc|blog|note|md|글/, 'nib'],
  [/exp|lab|test|sand|bench|실험/, 'flask'],
  [/idea|plan|biz|사업|기획|design/, 'compass'],
  [/cli|term|shell|ops|tool|infra/, 'terminal'],
  [/web|app|desk|ui|kit|sdk|code/, 'code'],
];

export function resolveWorkspaceIconKey(name: string, path = ''): WorkspaceIconKey {
  let hash = 0;
  for (const value of [name, path]) {
    const text = value.normalize('NFC').toLowerCase();
    for (const [pattern, key] of rules) if (pattern.test(text)) return key;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return keys[hash % keys.length];
}

export const WORKSPACE_ICON_COLORS: Record<WorkspaceIconKey, string> = {
  cube: 'var(--ws-cube)',
  nib: 'var(--ws-nib)',
  flask: 'var(--ws-flask)',
  compass: 'var(--ws-compass)',
  terminal: 'var(--ws-terminal)',
  code: 'var(--ws-code)',
  layers: 'var(--ws-layers)',
};

export function resolveWorkspaceIconColor(name: string, path?: string): string {
  return WORKSPACE_ICON_COLORS[resolveWorkspaceIconKey(name, path)];
}

interface IconProps {
  style?: React.CSSProperties;
  size?: number;
  className?: string;
}

function Icon({ size = 14, className, style, children }: React.PropsWithChildren<IconProps>) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className} style={style}>
      {children}
    </svg>
  );
}

export function WorkspaceGlyph({
  name, path, tone = 'color', style, ...props
}: IconProps & { name: string; path?: string; tone?: 'color' | 'mono' }) {
  const key = resolveWorkspaceIconKey(name, path);
  const iconStyle = tone === 'color' && style?.color === undefined
    ? { color: WORKSPACE_ICON_COLORS[key], ...style }
    : style;
  return <Icon {...props} style={iconStyle}>{glyphs[key]}</Icon>;
}

export const DashedSpinnerIcon = (props: IconProps) => (
  <Icon {...props} className="desk-t3-spinner"><circle cx="12" cy="12" r="9" strokeDasharray="4 4" /></Icon>
);
export const ShieldAlertIcon = (props: IconProps) => (
  <Icon {...props}><path d="M12 2 20 5v6q0 7-8 11-8-4-8-11V5zM12 7v5m0 3v.2" /></Icon>
);
export const CheckCircleIcon = (props: IconProps) => (
  <Icon {...props}><circle cx="12" cy="12" r="9.5" /><path d="m7.5 12 3 3 6-6" /></Icon>
);
export const FilterLinesIcon = (props: IconProps) => (
  <Icon {...props}><path d="M3 6h18M6 12h12M10 18h4" /></Icon>
);
export const ComposeIcon = (props: IconProps) => (
  <Icon {...props}><path d="M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M9 15l1-4 9-9 3 3-9 9z" /></Icon>
);
export const WorkspacePlusIcon = (props: IconProps) => (
  <Icon {...props}><path d="M12 21H5q-3 0-3-3V6q0-2 2-2h6l3 3h7q2 0 2 2v3M18 14v8m-4-4h8" /></Icon>
);
export const SwarmIcon = (props: IconProps) => (
  <Icon {...props}><circle cx="12" cy="5" r="3" /><circle cx="5" cy="18" r="3" />
    <circle cx="19" cy="18" r="3" /><path d="M12 8v5l-5 3m5-3 5 3" /></Icon>
);
export const BranchGlyphIcon = (props: IconProps) => (
  <Icon {...props}><path d="M6 3v14q0 3 3 3h9M6 7q0 3 3 3h9" /></Icon>
);
