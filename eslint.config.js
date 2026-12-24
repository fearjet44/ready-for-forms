import js from "@eslint/js";
import globals from "globals";

const sharedRules = {
  ...js.configs.recommended.rules,
  "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  // Control-character sanitization regexes are intentional.
  "no-control-regex": "off",
};

export default [
  {
    ignores: ["node_modules/", "out/", "forms/", "migrations/"],
  },
  {
    files: ["src/**", "scripts/**", "bin/**", "test/**"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.node,
    },
    rules: sharedRules,
  },
  {
    files: ["public/**/*.js"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.browser,
    },
    rules: sharedRules,
  },
];