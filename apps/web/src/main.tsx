import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.js";
import Workbench from "./Workbench.js";
import ProjectBoard from "./ProjectBoard.js";
import { inEmbeddedWorkbench } from "./workbench-embedded.js";
import "./styles.css";

const pathname = window.location.pathname;
const Screen = pathname === "/mirror/project-board" ? ProjectBoard : pathname === "/mirror/workbench" ? Workbench : App;
if ((Screen === ProjectBoard || Screen === Workbench) && inEmbeddedWorkbench()) {
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) {
      window.parent.postMessage({ type: "mirror:close-project-board" }, window.location.origin);
    }
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Screen />
  </React.StrictMode>,
);
