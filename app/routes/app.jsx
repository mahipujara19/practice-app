import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import { AppSidebar } from "../components/app-sidebar";
import sidebarStyles from "../styles/app-sidebar.css?url";

export const links = () => [{ rel: "stylesheet", href: sidebarStyles }];

export const loader = async ({ request }) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData();

  return (
    <AppProvider apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app/overview" rel="home">Overview</s-link>
        <s-link href="/app/overview">Overview</s-link>
        <s-link href="/app">Dashboard</s-link>
        <s-link href="/app/import">Import</s-link>
        <s-link href="/app/restock">Restock</s-link>
        <s-link href="/app/discounts">Discounts</s-link>
        <s-link href="/app/health">Product health</s-link>
        <s-link href="/app/history">Change history</s-link>
        <s-link href="/app/settings">Settings</s-link>
      </s-app-nav>
      <div className="ps-shell">
        <AppSidebar />
        <main className="ps-main">
          <Outlet />
        </main>
      </div>
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
