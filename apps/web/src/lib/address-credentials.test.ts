import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  arrivedWithOldLink,
  forgetOldLink,
  stripAddressCredentials,
  withoutCredentials,
} from "./address-credentials";

const fetchMock = vi.fn();
const open = (address: string) => window.history.replaceState(null, "", address);
const here = () => window.location.pathname + window.location.search + window.location.hash;

beforeEach(() => {
  forgetOldLink();
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://auth.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "publishable");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("启动时去掉地址里的登录凭证", () => {
  it.each([
    "/join#t=invite-token",
    "/login?next=%2Fjoin",
    "/login?next=/join",
    "/x?error=mine",
    "/x#section",
    "/x?type=recovery",
    "/",
  ])("不动：%s", (address) => {
    open(address);
    stripAddressCredentials();
    expect(here()).toBe(address);
    expect(arrivedWithOldLink()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["access_token", "refresh_token", "error_code", "error_description"])(
    "片段里有 %s：整段去掉",
    (key) => {
      open(`/record?next=/join#type=recovery&${key}=secret&expires_in=3600`);
      stripAddressCredentials();
      expect(here()).toBe("/record?next=/join");
      expect(arrivedWithOldLink()).toBe(true);
    },
  );

  it.each(["code", "token", "token_hash", "error_code", "error_description"])(
    "查询串里的 %s 去掉，其他参数一个字节都不变",
    (key) => {
      open(`/login?next=%2Fjoin&${key}=secret&type=recovery&q=a+b`);
      stripAddressCredentials();
      expect(here()).toBe("/login?next=%2Fjoin&type=recovery&q=a+b");
      expect(arrivedWithOldLink()).toBe(true);
    },
  );

  it("error 只在有 error_code 或 error_description 时一起去掉", () => {
    for (const other of ["error_code", "error_description"])
      expect(withoutCredentials({ search: `?error=a&${other}=b&next=/x`, hash: "" })?.search).toBe(
        "?next=/x",
      );
  });

  it("去掉查询串里的凭证时，邀请令牌的片段留着", () => {
    open("/join?code=abc#t=invite-token");
    stripAddressCredentials();
    expect(here()).toBe("/join#t=invite-token");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("有 access_token：用它请求一次退出，失败也不影响页面", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    open("/#access_token=a.b.c&refresh_token=r");
    stripAddressCredentials();
    stripAddressCredentials();
    expect(here()).toBe("/");
    expect(fetchMock.mock.calls).toEqual([
      [
        "http://auth.test/auth/v1/logout?scope=local",
        {
          method: "POST",
          headers: { apikey: "publishable", Authorization: "Bearer a.b.c" },
          keepalive: true,
        },
      ],
    ]);
  });

  it("只有 refresh_token 或查询串里的凭证：没有可用来退出的令牌，不发请求", () => {
    open("/?token=abc#refresh_token=r");
    stripAddressCredentials();
    expect(here()).toBe("/");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
