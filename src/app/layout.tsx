import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "G2P Advisor",
  description: "OpenG2P implementation advisor — chat and project-mode guidance",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): JSX.Element {
  return (
    <html lang="en">
      <body className="min-h-screen">{children}</body>
    </html>
  );
}
