"use client";

import React from "react";
import { SessionProvider, SessionProviderProps } from "next-auth/react";

const AuthProvider = ({
  children,
  ...props
}: React.PropsWithChildren<SessionProviderProps>) => {
  return <SessionProvider {...props}>{children}</SessionProvider>;
};

export default AuthProvider;
