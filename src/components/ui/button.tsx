import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-base leading-5 font-bold whitespace-nowrap transition-[background-color,box-shadow,transform,color] duration-150 ease-out select-none active:not-aria-[haspopup]:translate-y-[0.5px] disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // One per view. Institutional navy, white bold text.
        default: "bg-primary text-primary-foreground hover:bg-brand-ink active:bg-ink",
        // White with a 2px brand outline.
        secondary: "bg-surface text-brand shadow-[inset_0_0_0_2px_var(--brand)] hover:text-brand-ink hover:shadow-[inset_0_0_0_2px_var(--brand-ink)] hover:bg-hover",
        outline: "bg-surface text-brand shadow-[inset_0_0_0_2px_var(--brand)] hover:text-brand-ink hover:shadow-[inset_0_0_0_2px_var(--brand-ink)] hover:bg-hover",
        // Quiet: a blue text action, underlined on hover.
        ghost: "text-brand hover:underline hover:underline-offset-[0.15em] hover:bg-hover aria-expanded:bg-hover",
        // Only inside a confirmation. In lists a destructive action is `dangerText`.
        destructive: "bg-destructive text-white hover:bg-danger-ink",
        dangerText: "bg-surface text-danger shadow-[inset_0_0_0_2px_var(--danger)] hover:bg-danger-surface hover:text-danger-ink",
        link: "h-auto rounded-xs px-0 font-normal text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2",
      },
      size: {
        default: "h-10 gap-2 px-4",
        xs: "h-7 gap-1.5 px-2 text-sm [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-9 gap-2 px-3.5 text-sm",
        lg: "h-12 gap-2 px-6 text-lg",
        icon: "size-10",
        "icon-xs": "size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-9",
        "icon-lg": "size-12",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
