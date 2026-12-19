/** @type {import('tailwindcss').Config} */
// IronPulse palette: deep forest green primary, muted emerald for
// interaction, warm off-white surfaces, grey-green borders, charcoal-
// green typography. The emerald/slate scales are redefined here so
// every existing component inherits one consistent design system.
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        emerald: {
          50: '#eef5f1',
          100: '#dcebe2',
          200: '#b9d6c6',
          300: '#8fb8a2',
          400: '#5d9379',
          500: '#3a7a5c',
          600: '#1e5c42',
          700: '#174a35',
          800: '#123a2a',
          900: '#0d2c20',
          950: '#082017',
        },
        slate: {
          50: '#f7f6f2',
          100: '#efede6',
          200: '#e3e0d5',
          300: '#c9cec0',
          400: '#8a938a',
          500: '#67736a',
          600: '#4c584f',
          700: '#39443c',
          800: '#27312b',
          900: '#1a221d',
          950: '#111713',
        },
        amber: {
          50: '#faf3e3',
          100: '#f3e5c3',
          200: '#e9d49c',
          300: '#e3c98a',
          400: '#d1a94e',
          500: '#c08a2d',
          600: '#a9761f',
          700: '#96690f',
          800: '#7a560d',
          900: '#5f430a',
        },
        rose: {
          50: '#faf0ee',
          100: '#f3dcd8',
          200: '#e8bcb5',
          300: '#e0aca4',
          400: '#cf7d72',
          500: '#c0554a',
          600: '#ab463c',
          700: '#9c3d34',
          800: '#7f322b',
          900: '#632720',
        },
        // No random blue: sky becomes a quiet sage-grey.
        sky: {
          50: '#f0f4f1',
          100: '#e0e9e2',
          200: '#c2d2c7',
          300: '#9db5a6',
          400: '#7b9786',
          500: '#6b8577',
          600: '#56705f',
          700: '#465c4e',
          800: '#3d5547',
          900: '#2c4034',
        },
        brand: {
          50: '#eef5f1',
          100: '#dcebe2',
          500: '#3a7a5c',
          600: '#1e5c42',
          700: '#174a35',
          900: '#0d2c20',
        },
      },
    },
  },
  plugins: [],
};
