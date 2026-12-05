import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
    // useThemeSettings puts the palette-* classes on <html>; without this
    // the light-mode palettes are compiled away (css-tokens-compiled.spec).
    "./src/hooks/**/*.{js,ts,jsx,tsx,mdx}",
    // …and lib/palette.ts is where those class names are spelled out.
    "./src/lib/palette.ts",
    // Plugin pages, drivers and games. Without this a class used only there
    // (w-0.5, h-[280px], pr-16 in the energy and vehicle drivers) was never
    // generated and silently did nothing (tailwind-content-coverage.spec).
    "./src/plugins/**/*.{ts,tsx}",
    // The Words game's word lists: plain words, no markup ("sepia" is one).
    "!./src/plugins/games/words/data/**",
    // The creature drawings write class names too.
    "./src/lib/**/*.tsx",
  ],
  theme: {
  	container: {
  		center: true,
  		padding: '2rem',
  		screens: {
  			'2xl': '1400px'
  		}
  	},
  	extend: {
  		// Two steps below text-xs. These exist because 76 hard-coded
  		// `text-[Npx]` utilities were scattered across 36 files: px is absolute,
  		// so the "larger text" accessibility setting (which scales the root
  		// font size) provably did not move a single one of them, and the app's
  		// smallest text stayed 9-11px however hard a user asked (audit KB-23).
  		// rem fixes that, and gives the kiosk density step in globals.css one
  		// place to raise the floor (KB-56).
  		fontSize: {
  			'3xs': ['0.6875rem', { lineHeight: '1rem' }],
  			'2xs': ['0.75rem', { lineHeight: '1.05rem' }],
  		},
  		colors: {
  			border: 'hsl(var(--border))',
  			input: 'hsl(var(--input))',
  			ring: 'hsl(var(--ring))',
  			background: 'hsl(var(--background))',
  			foreground: 'hsl(var(--foreground))',
  			primary: {
  				DEFAULT: 'hsl(var(--primary))',
  				foreground: 'hsl(var(--primary-foreground))'
  			},
  			secondary: {
  				DEFAULT: 'hsl(var(--secondary))',
  				foreground: 'hsl(var(--secondary-foreground))'
  			},
  			destructive: {
  				DEFAULT: 'hsl(var(--destructive))',
  				foreground: 'hsl(var(--destructive-foreground))'
  			},
  			muted: {
  				DEFAULT: 'hsl(var(--muted))',
  				foreground: 'hsl(var(--muted-foreground))'
  			},
  			accent: {
  				DEFAULT: 'hsl(var(--accent))',
  				foreground: 'hsl(var(--accent-foreground))'
  			},
  			popover: {
  				DEFAULT: 'hsl(var(--popover))',
  				foreground: 'hsl(var(--popover-foreground))'
  			},
  			card: {
  				DEFAULT: 'hsl(var(--card))',
  				foreground: 'hsl(var(--card-foreground))'
  			},
  			month: {
  				primary: 'hsl(var(--month-primary))',
  				secondary: 'hsl(var(--month-secondary))',
  				accent: 'hsl(var(--month-accent))'
  			},
  			success: {
  				DEFAULT: 'hsl(var(--success))',
  				foreground: 'hsl(var(--success-foreground))'
  			},
  			warning: {
  				DEFAULT: 'hsl(var(--warning))',
  				foreground: 'hsl(var(--warning-foreground))'
  			},
  			info: {
  				DEFAULT: 'hsl(var(--info))',
  				foreground: 'hsl(var(--info-foreground))'
  			},
  			priority: {
  				low: 'hsl(var(--priority-low))',
  				medium: 'hsl(var(--priority-medium))',
  				high: 'hsl(var(--priority-high))'
  			},
  			weather: {
  				rain: 'hsl(var(--weather-rain))',
  				sun: 'hsl(var(--weather-sun))',
  				sunrise: 'hsl(var(--weather-sunrise))',
  				sunset: 'hsl(var(--weather-sunset))'
  			},
  			energy: {
  				solar: 'hsl(var(--energy-solar))',
  				battery: 'hsl(var(--energy-battery))',
  				grid: 'hsl(var(--energy-grid))',
  				consumption: 'hsl(var(--energy-consumption))'
  			},
  			'warning-strong': 'hsl(var(--warning-strong))',
  			'info-strong': 'hsl(var(--info-strong))',
  			'success-strong': 'hsl(var(--success-strong))',
  			state: {
  				on: 'hsl(var(--state-on))',
  				light: 'hsl(var(--state-light))',
  				cool: 'hsl(var(--state-cool))',
  				alert: 'hsl(var(--state-alert))',
  				off: 'hsl(var(--state-off))'
  			},
  			person: {
  				coral: '#E2664E',
  				amber: '#D98A2B',
  				citron: '#8E9B36',
  				forest: '#3FA56B',
  				teal: '#2E9BA6',
  				sky: '#4A8FD6',
  				indigo: '#6E72C9',
  				lilac: '#A968C4',
  				berry: '#D667A0',
  				clay: '#B07B53'
  			}
  		},
  		// Every step derives from --radius. xl/2xl/3xl previously kept Tailwind's
  		// fixed 12/16/24px, which happens to match the tokenised scale at the
  		// current --radius of 0.75rem — so 137 `rounded-xl` and 41 `rounded-2xl`
  		// usages looked consistent while being unable to follow the token
  		// (audit KB-31). Values are unchanged today; they now track.
  		borderRadius: {
  			sm: 'calc(var(--radius) - 4px)',
  			md: 'calc(var(--radius) - 2px)',
  			lg: 'var(--radius)',
  			xl: 'var(--radius)',
  			'2xl': 'calc(var(--radius) + 4px)',
  			'3xl': 'calc(var(--radius) + 12px)'
  		},
  		// boxShadow removed: these `shadow-elev-*` tokens duplicated the
  		// `.elev-*` utilities in globals.css, hard-coded the Salbei shadow tint
  		// instead of following --shadow-rgb, and had zero usages (audit KB-28).
  		// --font-cjk heads both stacks (globals.css): the family's picked
  		// Chinese face in a Chinese UI, an empty slot otherwise. Browsers
  		// take CJK glyphs from it per character, ahead of the Latin face.
  		fontFamily: {
  			sans: [
  				'var(--font-cjk)',
  				'var(--font-sans)',
  				'system-ui',
  				'sans-serif'
  			],
  			mono: [
  				'var(--font-mono)',
  				'monospace'
  			],
  			display: [
  				'var(--font-cjk)',
  				'var(--font-display)',
  				'system-ui',
  				'sans-serif'
  			]
  		},
  		keyframes: {
  			'accordion-down': {
  				from: { height: '0' },
  				to: { height: 'var(--radix-accordion-content-height)' }
  			},
  			'accordion-up': {
  				from: { height: 'var(--radix-accordion-content-height)' },
  				to: { height: '0' }
  			},
  			'fade-in': {
  				from: { opacity: '0' },
  				to: { opacity: '1' }
  			},
  			'fade-up': {
  				from: { opacity: '0', transform: 'translateY(10px)' },
  				to: { opacity: '1', transform: 'translateY(0)' }
  			},
  			'scale-in': {
  				from: { opacity: '0', transform: 'scale(0.95)' },
  				to: { opacity: '1', transform: 'scale(1)' }
  			}
  		},
  		animation: {
  			'accordion-down': 'accordion-down 0.2s ease-out',
  			'accordion-up': 'accordion-up 0.2s ease-out',
  			'fade-in': 'fade-in 0.5s ease-out',
  			'fade-up': 'fade-up 0.5s ease-out',
  			'scale-in': 'scale-in 0.3s ease-out'
  		}
  	}
  },
  plugins: [
    require("tailwindcss-animate"),
    require("@tailwindcss/typography"),
    // `reduce-motion:` follows this device's animation switch as well as the
    // OS setting (lib/motion.ts). Use it instead of `motion-reduce:`, which
    // only sees the OS.
    plugin(({ addVariant, addUtilities }) => {
      addVariant("reduce-motion", ':root:not([data-motion="full"]) &');
      // `can-hover:` applies only on a device that hovers: a mouse or a
      // trackpad. A control that waits for a hover must hide behind it
      // (`can-hover:opacity-0 can-hover:group-hover:opacity-100`), because a
      // wall panel or a tablet is touch at any width and never hovers, so a
      // control hidden there was simply gone (hover-reveal-source.spec.ts).
      addVariant("can-hover", "@media (hover: hover) and (pointer: fine)");
      // `hit-44`: a finger-sized hit area around a smaller control without
      // changing its size or the layout. An invisible ::after, centred on
      // the control, at least 2.75rem (44 px) square; taps on it are taps on
      // the control. The control must be positioned (it takes `relative`
      // unless it is already absolute or fixed), and no ancestor between it
      // and the screen may clip it with overflow (touch-targets-live.spec.ts).
      addUtilities({
        ".hit-44": {
          "&:not(.absolute):not(.fixed)": { position: "relative" },
          "&::after": {
            content: '""',
            position: "absolute",
            left: "50%",
            top: "50%",
            width: "max(100%, 2.75rem)",
            height: "max(100%, 2.75rem)",
            transform: "translate(-50%, -50%)",
          },
        },
      });
    }),
  ],
};

export default config;
