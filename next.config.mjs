/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ["unpdf", "mammoth"],
  },
  // Fix EPERM trashing pages WITH assets/ on Windows: the dev watcher held
  // a handle on runtime-created data dirs, which made libuv fs.rename fail.
  // These dirs hold only page data (main.md + assets), never source, so
  // excluding them from HMR watching is behavior-preserving for the build.
  // Root-anchored on purpose: a bare `pages/**` would also match
  // `lib/pages/` sources and break hot-reload for them.
  webpack: (config, { dev }) => {
    if (dev) {
      const root = process.cwd().replace(/\\/g, "/");
      config.watchOptions = {
        ...config.watchOptions,
        ignored: [`${root}/pages/**`, `${root}/.mize/**`, `${root}/.trash/**`, "**/node_modules/**"],
      };
    }
    return config;
  },
};

export default nextConfig;
