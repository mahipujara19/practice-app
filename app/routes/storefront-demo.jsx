import { useEffect, useState } from "react";

const STORE_DOMAIN = "e-commerce-kjzekdun.myshopify.com";
const API_VERSION = "2026-10";
const STOREFRONT_TOKEN = "c876a21087ad6aaa7fe9a36ff3d875f9";

const STOREFRONT_PRODUCTS_QUERY = `
  query GetFiveStorefrontProducts {
    products(first: 5) {
      nodes {
        id
        title
        handle
        description
        priceRange {
          minVariantPrice {
            amount
            currencyCode
          }
        }
        featuredImage {
          url
          altText
        }
      }
    }
  }
`;

export default function StorefrontDemo() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    async function fetchStorefrontProducts() {
      try {
        const response = await fetch(
          `https://${STORE_DOMAIN}/api/${API_VERSION}/graphql.json`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Shopify-Storefront-Access-Token": STOREFRONT_TOKEN,
            },
            body: JSON.stringify({ query: STOREFRONT_PRODUCTS_QUERY }),
          }
        );

        const json = await response.json();
        if (json.errors?.length) {
          throw new Error(json.errors.map((e) => e.message).join(", "));
        }

        setProducts(json.data?.products?.nodes ?? []);
      } catch (err) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    }

    fetchStorefrontProducts();
  }, []);

  return (
    <div style={{ maxWidth: 960, margin: "40px auto", padding: "0 20px", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ marginBottom: 4 }}>Headless React Storefront Demo</h1>
      <p style={{ color: "#555", marginTop: 0, marginBottom: 24 }}>
        Fetched directly from the browser via <strong>Shopify Storefront GraphQL API</strong> (no backend proxy).
      </p>

      {loading && <p>Loading 5 products from Storefront API...</p>}
      {error && <p style={{ color: "crimson" }}>Error: {error}</p>}

      {!loading && !error && products.length === 0 && (
        <p>No products returned. Make sure at least 5 products are published to the Headless sales channel!</p>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 20 }}>
        {products.map((product) => {
          const price = product.priceRange?.minVariantPrice;
          return (
            <div
              key={product.id}
              style={{
                border: "1px solid #e1e3e5",
                borderRadius: 10,
                padding: 16,
                background: "#fff",
              }}
            >
              {product.featuredImage?.url ? (
                <img
                  src={product.featuredImage.url}
                  alt={product.featuredImage.altText || product.title}
                  style={{ width: "100%", height: 180, objectFit: "cover", borderRadius: 6, marginBottom: 12 }}
                />
              ) : (
                <div
                  style={{
                    width: "100%",
                    height: 180,
                    background: "#f4f6f8",
                    borderRadius: 6,
                    marginBottom: 12,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#8c9196",
                    fontSize: 13,
                  }}
                >
                  No Image
                </div>
              )}
              <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>{product.title}</h3>
              <p style={{ margin: "0 0 12px", fontWeight: 600, color: "#008060" }}>
                {price ? `${price.currencyCode} ${Number(price.amount).toFixed(2)}` : "N/A"}
              </p>
              <a
                href={`https://${STORE_DOMAIN}/products/${product.handle}`}
                target="_blank"
                rel="noreferrer"
                style={{ fontSize: 13, color: "#005bd3", textDecoration: "none" }}
              >
                View on Store →
              </a>
            </div>
          );
        })}
      </div>
    </div>
  );
}
