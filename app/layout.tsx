import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import site from '@/site.json';
import OwnerMenu from './owner-menu';
import './globals.css';

export const metadata: Metadata = {
    title: { default: site.name, template: `%s · ${site.name}` },
    description: site.description
};

export default function RootLayout({ children }: { children: ReactNode }) {
    return (
        <html lang="en">
            <body>
                <header>
                    <Link href="/">{site.name}</Link>
                    <OwnerMenu />
                </header>
                {children}
            </body>
        </html>
    );
}
