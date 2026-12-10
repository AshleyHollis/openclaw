import { lazy } from "solid-js";

// Keep Pages and plugin-section renderers out of the initial Chat bundle.
export const SidebarPagesMenu = lazy(() => import("./app-sidebar-pages-menu.tsx"), {
  export: "SidebarPagesMenu",
});
export const SidebarPluginSection = lazy(() => import("./app-sidebar-pages-menu.tsx"), {
  export: "SidebarPluginSection",
});
