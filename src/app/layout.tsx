import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: { default: '晟帆国旅 · 把相聚安排好', template: '%s · 晟帆国旅' },
  description: '私人定制旅行、企业活动与商务接待，从一个想法，到每一程的妥善安排。',
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN" data-dir="porcelain" data-theme="light" data-density="comfortable" data-ui-stage="testing"><head>
    <link rel="stylesheet" href="/design/tokens/base.css" />
    <link rel="stylesheet" href="/design/tokens/xuan.css" />
    <link rel="stylesheet" href="/design/tokens/porcelain.css" />
    <link rel="stylesheet" href="/design/ui.css" />
    <link rel="stylesheet" href="/design/testing.css" />
  </head><body>{children}</body></html>;
}
