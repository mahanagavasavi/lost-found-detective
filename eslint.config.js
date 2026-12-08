import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import hooks from 'eslint-plugin-react-hooks'

export default tseslint.config(
  { ignores: ['dist', 'server/dist'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  hooks.configs.flat.recommended,
)
