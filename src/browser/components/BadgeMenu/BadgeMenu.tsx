import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp } from "lucide-react";

import { Button } from "@/browser/components/Button/Button";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { cn } from "@/common/lib/utils";

interface BadgeMenuProps {
  /** Accessible name of the trigger. */
  label: string;
  menuLabel: string;
  trigger: ReactNode;
  menuDirection?: "up" | "down";
  className?: string;
  children: (close: () => void) => ReactNode;
}

function placeMenu(trigger: DOMRect, direction: "up" | "down" = "down"): CSSProperties {
  const viewportMargin = 8;
  const width = Math.min(288, window.innerWidth - viewportMargin * 2);
  const left = Math.min(
    Math.max(trigger.right - width, viewportMargin),
    window.innerWidth - width - viewportMargin
  );
  return {
    left,
    width,
    ...(direction === "up"
      ? { bottom: window.innerHeight - trigger.top + 4 }
      : { top: trigger.bottom + 4 }),
  };
}

type ElementRef = RefObject<HTMLElement | null>;

function contains(refs: ElementRef[], target: Node): boolean {
  return refs.some((ref) => ref.current?.contains(target));
}

/** Focuses the first link of an open menu, and closes it on an outside click or a hidden trigger. */
function useOpenMenu(
  isOpen: boolean,
  setIsOpen: (isOpen: boolean) => void,
  containerRef: ElementRef,
  triggerRef: ElementRef,
  menuRef: ElementRef
): void {
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    // The portal puts the menu last in the Tab order instead of right after the trigger.
    menuRef.current
      ?.querySelector<HTMLElement>("a[role='menuitem']")
      ?.focus({ preventScroll: true });

    const handleClickOutside = (event: globalThis.MouseEvent) => {
      if (!contains([containerRef, menuRef], event.target as Node)) {
        setIsOpen(false);
      }
    };

    // The header and footer hide their trigger with CSS at some widths, and that no longer
    // hides the portaled menu with it.
    const handleResize = () => {
      if (triggerRef.current?.getClientRects().length === 0) {
        setIsOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("resize", handleResize);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("resize", handleResize);
    };
  }, [isOpen, setIsOpen, containerRef, triggerRef, menuRef]);
}

/** A header or footer badge that opens a menu of links. */
export function BadgeMenu(props: BadgeMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const toggleMenu = (event: MouseEvent<HTMLButtonElement>) => {
    if (isOpen) {
      setIsOpen(false);
      return;
    }

    setMenuStyle(placeMenu(event.currentTarget.getBoundingClientRect(), props.menuDirection));
    setIsOpen(true);
  };

  useOpenMenu(isOpen, setIsOpen, containerRef, triggerRef, menuRef);

  return (
    <div
      ref={containerRef}
      className={cn("relative shrink-0", props.className)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && isOpen) {
          event.preventDefault();
          stopKeyboardPropagation(event);
          setIsOpen(false);
          triggerRef.current?.focus();
        }
      }}
    >
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        className="text-muted h-6 shrink-0 gap-1 px-2 text-xs font-medium"
        aria-label={props.label}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        onClick={toggleMenu}
      >
        {props.trigger}
        {isOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
      </Button>

      {isOpen &&
        // Portaled because `fixed` does not escape the footer row's edge-fade mask, which hides
        // and stops clicks on anything the row paints outside its own box.
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={props.menuLabel}
            className="bg-surface-primary border-border-light fixed z-[1020] max-w-[calc(100vw-1rem)] overflow-hidden rounded-md border shadow-lg"
            style={menuStyle}
          >
            <div className="max-h-80 overflow-y-auto py-1">
              {props.children(() => setIsOpen(false))}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
