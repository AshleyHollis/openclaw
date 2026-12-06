import { Match, Switch } from "solid-js";
import { titleForRoute, type NavigationRouteId } from "../app-navigation.ts";
import { automationsFiltered } from "../lib/cron/automations-filter.ts";
import { t } from "../lib/reactive/i18n.ts";
import { navigationSectionForPage } from "../plugins/navigation-sections.ts";
import { SidebarPanelFilter, SidebarPanelHeader } from "./app-sidebar-panel-header.tsx";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";

export function SidebarSectionHeader(props: { host: AppSidebarRenderHost }) {
  const host = props.host;
  return (
    <Switch>
      <Match when={host.navigationView === "automations"}>
        <SidebarAutomationsHeader host={host} />
      </Match>
      <Match when={host.navigationView === "customize"}>
        <SidebarCustomizeHeader host={host} />
      </Match>
      <Match when={host.navigationView === "online"}>
        <SidebarOnlineHeader host={host} />
      </Match>
      <Match when={host.navigationView === "plugin"}>
        <SidebarPluginSectionHeader host={host} />
      </Match>
      <Match when={host.navigationView === "sessions" && host.contextualSidebar}>
        {(sidebar) => <SidebarPageHeader host={host} route={sidebar().key} />}
      </Match>
    </Switch>
  );
}

function SidebarAutomationsHeader(props: { host: AppSidebarRenderHost }) {
  return (
    <SidebarPanelHeader onToggleSidebar={props.host.onToggleSidebar}>
      <span class="sidebar-panel-header__title">{titleForRoute("cron", t)}</span>
      <SidebarPanelFilter
        menus={props.host.sidebarMenus}
        menu="automationsFilter"
        expanded={props.host.sidebarMenus.automationsFilterMenuPosition !== null}
        filtered={automationsFiltered()}
        title={t("chat.sidebar.menuFilters")}
        label={t("chat.sidebar.menuFilters")}
      />
    </SidebarPanelHeader>
  );
}

function SidebarCustomizeHeader(props: { host: AppSidebarRenderHost }) {
  return (
    <SidebarPanelHeader onToggleSidebar={props.host.onToggleSidebar}>
      <span class="sidebar-panel-header__title">{titleForRoute("plugins", t)}</span>
    </SidebarPanelHeader>
  );
}

/** A page that brings its own sidebar list, like Systems, heads it with its own title. */
function SidebarPageHeader(props: { host: AppSidebarRenderHost; route: NavigationRouteId }) {
  return (
    <SidebarPanelHeader onToggleSidebar={props.host.onToggleSidebar}>
      <span class="sidebar-panel-header__title">{titleForRoute(props.route, t)}</span>
    </SidebarPanelHeader>
  );
}

/** A plugin page that lists its child items heads them with its own navigation label. */
function SidebarPluginSectionHeader(props: { host: AppSidebarRenderHost }) {
  const label = () =>
    navigationSectionForPage(props.host.pluginNavigation(), props.host.activePluginTabId)?.value
      .label;
  return (
    <SidebarPanelHeader onToggleSidebar={props.host.onToggleSidebar}>
      <span class="sidebar-panel-header__title">{label()}</span>
    </SidebarPanelHeader>
  );
}

function SidebarOnlineHeader(props: { host: AppSidebarRenderHost }) {
  const people = () => props.host.people;
  return (
    <SidebarPanelHeader onToggleSidebar={props.host.onToggleSidebar}>
      <span class="sidebar-panel-header__title">{t("presence.peopleTitle")}</span>
      <SidebarPanelFilter
        menus={props.host.sidebarMenus}
        menu="peopleFilter"
        class="sidebar-online__filter-toggle"
        expanded={props.host.sidebarMenus.peopleFilterMenuPosition !== null}
        filtered={people().statusFilter === "running" || people().presenceFilter === "all"}
        title={t("presence.filters.label")}
        label={t("presence.filters.label")}
      />
    </SidebarPanelHeader>
  );
}
