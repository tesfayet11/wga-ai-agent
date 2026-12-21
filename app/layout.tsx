import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./app.css";
import "@aws-amplify/ui-react/styles.css";
import ConfigureAmplify from "./ConfigureAmplify";

const inter = Inter({ subsets: ["latin"] });

export const metadata: Metadata = {
  title: "WGA Assistant",
  description: "AI assistant for Windows of Green Africa",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className={inter.className}>
        <ConfigureAmplify />
        {children}
      </body>
    </html>
  );
}
