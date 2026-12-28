import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../mocks/logger.js'

describe('postgres-config', () => {
  describe('configurePgTypes', () => {
    let mockLogger: ReturnType<typeof createMockLogger>

    beforeEach(() => {
      mockLogger = createMockLogger()
      vi.resetModules()
    })

    it('should configure PostgreSQL type parsers successfully', async () => {
      const mockSetTypeParser = vi.fn()
      const mockTypes = {
        setTypeParser: mockSetTypeParser,
      }

      vi.doMock('pg', () => ({
        default: {
          types: mockTypes,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockSetTypeParser).toHaveBeenCalledTimes(7)

      expect(mockSetTypeParser).toHaveBeenCalledWith(1082, expect.any(Function)) // date
      expect(mockSetTypeParser).toHaveBeenCalledWith(1114, expect.any(Function)) // timestamp without timezone
      expect(mockSetTypeParser).toHaveBeenCalledWith(1184, expect.any(Function)) // timestamp with timezone
      expect(mockSetTypeParser).toHaveBeenCalledWith(1083, expect.any(Function)) // time without timezone
      expect(mockSetTypeParser).toHaveBeenCalledWith(1266, expect.any(Function)) // time with timezone

      expect(mockSetTypeParser).toHaveBeenCalledWith(114, expect.any(Function)) // json
      expect(mockSetTypeParser).toHaveBeenCalledWith(3802, expect.any(Function)) // jsonb

      expect(mockLogger.debug).toHaveBeenCalledWith(
        'PostgreSQL type parsers configured successfully',
      )
    })

    it('should return strings unchanged for date parsers', async () => {
      const mockSetTypeParser = vi.fn()
      const mockTypes = {
        setTypeParser: mockSetTypeParser,
      }

      vi.doMock('pg', () => ({
        default: {
          types: mockTypes,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      const dateParserCall = mockSetTypeParser.mock.calls.find(
        (call) => call[0] === 1082,
      )
      expect(dateParserCall).toBeDefined()

      const parserFn = dateParserCall?.[1]
      expect(parserFn).toBeTypeOf('function')

      const testDate = '2024-01-15'
      expect(parserFn(testDate)).toBe(testDate)
    })

    it.each([
      ['2026-02-02 16:00:00-08', '2026-02-03T00:00:00.000Z'],
      ['2026-02-02 16:00:00.123456+05:30', '2026-02-02T10:30:00.123Z'],
      ['2026-02-02 16:00:00+00', '2026-02-02T16:00:00.000Z'],
      ['infinity', 'infinity'],
      ['0044-03-15 00:00:00+00 BC', '0044-03-15 00:00:00+00 BC'],
    ])('should read the timestamptz %s as %s', async (raw, expected) => {
      const mockSetTypeParser = vi.fn()
      vi.doMock('pg', () => ({
        default: { types: { setTypeParser: mockSetTypeParser } },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      const parserFn = mockSetTypeParser.mock.calls.find(
        (call) => call[0] === 1184,
      )?.[1]
      expect(parserFn(raw)).toBe(expected)
    })

    it('should return strings unchanged for JSON parsers', async () => {
      const mockSetTypeParser = vi.fn()
      const mockTypes = {
        setTypeParser: mockSetTypeParser,
      }

      vi.doMock('pg', () => ({
        default: {
          types: mockTypes,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      const jsonParserCall = mockSetTypeParser.mock.calls.find(
        (call) => call[0] === 114,
      )
      expect(jsonParserCall).toBeDefined()

      const parserFn = jsonParserCall?.[1]
      expect(parserFn).toBeTypeOf('function')

      const testJson = '{"key":"value"}'
      expect(parserFn(testJson)).toBe(testJson)
    })

    it('should be idempotent and not configure twice', async () => {
      const mockSetTypeParser = vi.fn()
      const mockTypes = {
        setTypeParser: mockSetTypeParser,
      }

      vi.doMock('pg', () => ({
        default: {
          types: mockTypes,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )

      await configFn(mockLogger)
      await configFn(mockLogger)

      expect(mockSetTypeParser).toHaveBeenCalledTimes(7)
      expect(mockLogger.debug).toHaveBeenCalledTimes(1)
    })

    it('should log warning if setTypeParser is not available', async () => {
      vi.doMock('pg', () => ({
        default: {
          types: {}, // No setTypeParser method
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'PostgreSQL types.setTypeParser not available',
      )
      expect(mockLogger.debug).not.toHaveBeenCalled()
    })

    it('should log warning if pg module import fails', async () => {
      vi.doMock('pg', () => {
        throw new Error('Module not found')
      })

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockLogger.warn).toHaveBeenCalledWith(
        { error: expect.any(Error) },
        'Failed to configure PostgreSQL type parsers',
      )
      expect(mockLogger.debug).not.toHaveBeenCalled()
    })

    it('should handle types being undefined', async () => {
      vi.doMock('pg', () => ({
        default: {
          types: undefined,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'PostgreSQL types.setTypeParser not available',
      )
    })

    it('should handle types being null', async () => {
      vi.doMock('pg', () => ({
        default: {
          types: null,
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'PostgreSQL types.setTypeParser not available',
      )
    })

    it('should handle types not being an object', async () => {
      vi.doMock('pg', () => ({
        default: {
          types: 'not an object',
        },
      }))

      const { configurePgTypes: configFn } = await import(
        '../../../src/utils/postgres-config.js'
      )
      await configFn(mockLogger)

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'PostgreSQL types.setTypeParser not available',
      )
    })
  })
})
