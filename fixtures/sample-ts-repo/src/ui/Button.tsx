import type { User } from "../types";

export interface ButtonProps {
  user: User;
  onClick: () => void;
}

/** Greets the user. */
export const Button = ({ user, onClick }: ButtonProps) => (
  <button type="button" onClick={onClick}>
    {user.name}
  </button>
);
