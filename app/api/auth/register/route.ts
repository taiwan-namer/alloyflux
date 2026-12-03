import {
  createUser,
  homePathFor,
  issueSessionToken,
  jsonError,
  publicUser,
  sessionCookieHeader,
  type User,
  type UserRole,
} from "@/lib/auth";
import { balance } from "@/lib/store";

export const dynamic = "force-dynamic";

export type RegisterRouteDeps = {
  createUser?: typeof createUser;
  balanceOf?: (userId: string) => Promise<number>;
};

export async function handleRegisterPost(
  req: Request,
  deps: RegisterRouteDeps = {},
): Promise<Response> {
  try {
    const body = (await req.json()) as {
      email?: string;
      password?: string;
      name?: string;
      role?: UserRole;
    };
    if (!body.email?.trim() || !body.password) {
      return Response.json({ error: "請填 Email 與密碼" }, { status: 400 });
    }
    const role: UserRole = body.role === "supplier" ? "supplier" : "buyer";
    const create = deps.createUser ?? createUser;
    const user = await create({
      email: body.email,
      password: body.password,
      name: body.name,
      role,
    });
    const token = issueSessionToken(user.id);
    const balanceOf = deps.balanceOf ?? balance;
    return new Response(
      JSON.stringify({
        ok: true,
        user: publicUser(user),
        balance: await balanceOf(user.id),
        redirect: homePathFor(user),
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": sessionCookieHeader(token),
        },
      },
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleRegisterPost(req);
}
