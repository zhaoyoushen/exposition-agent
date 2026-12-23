import { AuthForm } from "@/components/auth-form";
import { LoginDeviceNotice } from "@/components/device/login-device";

export default function Page() {
  return (
    <>
      <LoginDeviceNotice />
      <AuthForm mode="login" />
    </>
  );
}
