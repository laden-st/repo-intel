import { render } from "@solidjs/web";

import { App } from "./app.tsx";
// oxlint-disable-next-line import/no-unassigned-import -- Vite takes the styles from here.
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no element with the id root");
render(() => <App />, root);
