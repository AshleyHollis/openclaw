import type { JSX } from "@solidjs/web";
import { beginNativeWindowDrag } from "../app/native-window-drag.ts";
import { SidebarCollapseToggle } from "./sidebar-collapse-toggle.tsx";
import type { SidebarFilterMenu, SidebarMenus } from "./sidebar-menus.tsx";
import { Icon } from "./solid/icon.tsx";

/** Every panel header renders above the list scroller with one geometry, so it stays pinned
    and clears the scrollbar gutter on Sessions, Pages, and Users alike. */
export function SidebarPanelHeader(props: {
  class?: string;
  onToggleSidebar?: () => void;
  children: JSX.Element;
}) {
  return (
    <div class={["sidebar-panel-header", props.class]} onMouseDown={beginNativeWindowDrag}>
      {props.children}
      <SidebarCollapseToggle onToggle={() => props.onToggleSidebar?.()} />
    </div>
  );
}

export function SidebarPanelFilter(props: {
  menus: Pick<SidebarMenus, "togglePositionedMenu">;
  menu: SidebarFilterMenu;
  expanded: boolean;
  filtered: boolean;
  title: string;
  label: string;
  description?: string;
  class?: string;
}) {
  return (
    <button
      type="button"
      class={[
        "sidebar-session-toolbar__button sidebar-session-sort",
        props.class,
        { "sidebar-session-sort--filtered": props.filtered },
      ]}
      title={props.title}
      aria-label={props.label}
      aria-description={props.description}
      aria-haspopup="dialog"
      aria-expanded={props.expanded ? "true" : "false"}
      onClick={(event: MouseEvent) => {
        if (event.currentTarget instanceof HTMLElement) {
          props.menus.togglePositionedMenu(props.menu, event.currentTarget);
        }
      }}
    >
      <Icon name="listFilter" />
    </button>
  );
}
