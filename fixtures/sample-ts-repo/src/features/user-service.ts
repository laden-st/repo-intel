// Type-only imports (both forms) next to value imports through tsconfig paths.
import type { User } from "@app/types";
import { type UserId } from "@app/types";
import { capitalizeDefault, sum } from "@utils";

export class UserService {
  private readonly users = new Map<UserId, User>();

  add(user: User): number {
    this.users.set(user.id, { ...user, name: capitalizeDefault(user.name) });
    return sum(this.users.size, 0);
  }
}
