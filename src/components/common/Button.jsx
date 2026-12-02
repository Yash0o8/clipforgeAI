import { forwardRef } from 'react';
import { Loader } from 'lucide-react';

/* Variant -> classes. Kept flat so the scale stays consistent everywhere. */
const VARIANTS = {
  primary:
    'bg-gradient-to-br from-amber-400 via-amber-400 to-amber-500 text-[#1a1006] font-bold ' +
    'shadow-[0_10px_32px_-12px_rgba(255,163,71,0.7)] hover:from-amber-300 hover:to-amber-400 ' +
    'hover:shadow-[0_14px_40px_-10px_rgba(255,163,71,0.85)] active:from-amber-500 active:to-amber-600 ' +
    'disabled:hover:from-amber-400 disabled:hover:to-amber-500',
  secondary:
    'bg-ink-800/90 text-primary border border-line-strong hover:bg-ink-750 hover:border-violet-400/60 active:bg-ink-800',
  ghost:
    'bg-transparent text-secondary hover:bg-ink-800/70 hover:text-violet-200 active:bg-ink-850',
  subtle:
    'bg-violet-500/12 text-violet-200 border border-violet-400/25 hover:bg-violet-500/20 hover:text-violet-100',
  danger: 'bg-danger/12 text-danger border border-danger/30 hover:bg-danger/20 hover:text-danger/80',
  outline:
    'bg-transparent text-primary border border-line-strong hover:bg-ink-850 hover:border-amber-400/60',
};

const SIZES = {
  xs: 'h-7 px-2.5 text-xs gap-1.5 rounded-md',
  sm: 'h-8.5 px-3 text-[13px] gap-1.5 rounded-lg',
  md: 'h-10 px-4 text-sm gap-2 rounded-lg',
  lg: 'h-11.5 px-5 text-[15px] gap-2 rounded-xl',
};

const BASE =
  'relative inline-flex select-none items-center justify-center whitespace-nowrap font-medium ' +
  'transition-[background-color,border-color,color,transform,box-shadow] duration-150 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-amber-300 ' +
  'disabled:pointer-events-none disabled:opacity-45 active:translate-y-px';

/**
 * The single button primitive for the app.
 *
 * Polymorphic via `as`, which lets it render a react-router `Link` (or `a`)
 * while keeping identical styling and keyboard behaviour.
 *
 * @param {object} props
 * @param {'primary'|'secondary'|'ghost'|'subtle'|'danger'|'outline'} [props.variant]
 * @param {'xs'|'sm'|'md'|'lg'} [props.size]
 * @param {boolean} [props.loading]  Shows a spinner and blocks interaction.
 * @param {boolean} [props.iconOnly]  Square padding, for toolbar buttons.
 * @param {boolean} [props.fullWidth]
 * @param {React.ElementType} [props.as]  Element or component to render.
 */
export const Button = forwardRef(function Button(
  {
    as: Component = 'button',
    variant = 'primary',
    size = 'md',
    loading = false,
    iconOnly = false,
    fullWidth = false,
    className = '',
    children,
    disabled,
    type,
    ...rest
  },
  ref
) {
  const isNativeButton = Component === 'button';
  const resolvedType = isNativeButton ? (type ?? 'button') : undefined;

  const widthClass = iconOnly
    ? size === 'xs'
      ? 'w-7 px-0'
      : size === 'sm'
        ? 'w-8.5 px-0'
        : size === 'lg'
          ? 'w-11.5 px-0'
          : 'w-10 px-0'
    : '';

  return (
    <Component
      ref={ref}
      type={resolvedType}
      disabled={isNativeButton ? disabled || loading : undefined}
      aria-busy={loading || undefined}
      aria-disabled={!isNativeButton && (disabled || loading) ? true : undefined}
      className={`${BASE} ${VARIANTS[variant] ?? VARIANTS.primary} ${SIZES[size] ?? SIZES.md} ${widthClass} ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
      {...rest}
    >
      {loading && <Loader aria-hidden className="size-3.5 shrink-0 animate-spin" />}
      {children}
    </Component>
  );
});

/**
 * Small square icon button with a required accessible name.
 * Separate from `Button` because it always needs `label` rather than children.
 */
export const IconButton = forwardRef(function IconButton(
  { label, size = 'md', variant = 'ghost', className = '', children, ...rest },
  ref
) {
  return (
    <Button
      ref={ref}
      as="button"
      type="button"
      aria-label={label}
      title={label}
      iconOnly
      variant={variant}
      size={size}
      className={className}
      {...rest}
    >
      {children}
    </Button>
  );
});
