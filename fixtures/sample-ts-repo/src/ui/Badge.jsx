import { capitalize } from "../utils/strings";

export function Badge({ label }) {
  return <span className="badge">{capitalize(label)}</span>;
}
