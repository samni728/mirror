import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.js";
import Workbench from "./Workbench.js";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {window.location.pathname === "/mirror/workbench" ? <Workbench /> : <App />}
  </React.StrictMode>,
);
