import React, { useId } from 'react';
import { Cpu } from 'lucide-react';
import { BUILTIN_PLUGIN_IDS } from '../kernel/shared/types';

export interface ProviderIconProps {
  adapterId?: string | null;
  size?: number;
  tone?: 'mono' | 'brand';
  className?: string;
  style?: React.CSSProperties;
  title?: string;
}

const brands = new Map<string, { label: string; brandColor: string; path: string }>([
  [BUILTIN_PLUGIN_IDS.AGENT_AGY, {
    label: 'Google Gemini (반중력)',
    brandColor: '#4285F4',
    path: 'M12 0C12 6.627 6.627 12 0 12C6.627 12 12 17.373 12 24C12 17.373 17.373 12 24 12C17.373 12 12 6.627 12 0Z',
  }],
  [BUILTIN_PLUGIN_IDS.AGENT_CLAUDE, {
    label: 'Claude',
    brandColor: '#D97757',
    path: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z',
  }],
  [BUILTIN_PLUGIN_IDS.AGENT_PI, {
    label: 'Pi',
    brandColor: '#d87a42',
    path: 'M2 7C3 4 5 3 8 3H22V6.5H18L17.5 15.5Q17.5 19 22 16.5V20Q14 24 14 16L14.5 6.5H10.5Q10 18 7 21L3 20Q6.5 15 7 6.5Q4.5 6.5 2 10Z',
  }],
  [BUILTIN_PLUGIN_IDS.AGENT_CODEX, {
    label: 'OpenAI Codex',
    brandColor: '#10A37F',
    path: 'M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z',
  }],
]);

export function getProviderBrandMeta(adapterId?: string | null): { label: string; brandColor: string } {
  const brand = brands.get(adapterId || '');
  return brand
    ? { label: brand.label, brandColor: brand.brandColor }
    : { label: adapterId || 'AI', brandColor: 'var(--muted)' };
}

export const ProviderIcon: React.FC<ProviderIconProps> = ({
  adapterId,
  size = 14,
  tone = 'mono',
  className,
  style,
  title,
}) => {
  const brand = brands.get(adapterId || '');
  const gradId = useId();
  const applyBrandColor = tone === 'brand' && style?.color === undefined;
  const showGradient = applyBrandColor && adapterId === BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const common = {
    'data-provider': adapterId || 'unknown',
    'aria-hidden': title ? undefined : true,
    role: title ? 'img' : undefined,
    'aria-label': title,
    className: className ? `shrink-0 ${className}` : 'shrink-0',
    style: applyBrandColor
      ? { ...style, color: brand?.brandColor ?? 'var(--muted)' }
      : style,
  };
  const tooltip = title ? <title>{title}</title> : null;
  if (!brand) return <Cpu size={size} {...common}>{tooltip}</Cpu>;

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" {...common}>
      {tooltip}
      {showGradient && (
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#1A73E8" />
            <stop offset="52%" stopColor="#5B6AF5" />
            <stop offset="100%" stopColor="#9B51E0" />
          </linearGradient>
        </defs>
      )}
      <path d={brand.path} fill={showGradient ? `url(#${gradId})` : 'currentColor'} />
    </svg>
  );
};
