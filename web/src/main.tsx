import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installOperatorFetch } from "./shell/operatorSession";

// Under Pantheon: the CSRF header on every own request, and sign-in on a refused action.
installOperatorFetch();

const container = document.getElementById("root");
if (!container) {
  throw new Error("root element not found");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
