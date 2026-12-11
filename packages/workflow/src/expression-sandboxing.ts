import { type ASTAfterHook, type ASTBeforeHook, astBuilders as b, astVisit } from '@n8n/tournament';

import { ExpressionError } from './errors';
import { isSafeExpressionProperty } from './utils';

export const sanitizerName = '__sanitize';
const sanitizerIdentifier = b.identifier(sanitizerName);

export const DOLLAR_SIGN_ERROR = 'Cannot access "$" without calling it as a function';

/**
 * Helper to check if an expression is a valid property access with $ as the property.
 * Returns true for obj.$ or obj.nested.$ but false for bare $ or other expression contexts.
 */
const isValidDollarPropertyAccess = (expr: unknown): boolean => {
	if (
		typeof expr !== 'object' ||
		expr === null ||
		!('type' in expr) ||
		expr.type !== 'MemberExpression' ||
		!('property' in expr) ||
		!('object' in expr)
	) {
		return false;
	}

	const property = expr.property;
	const object = expr.object;

	// $ must be the property
	const isPropertyDollar =
		typeof property === 'object' &&
		property !== null &&
		'name' in property &&
		property.name === '$';

	// $ must NOT be the object (to block $.something)
	const isObjectDollar =
		typeof object === 'object' && object !== null && 'name' in object && object.name === '$';

	// Object must be an Identifier (obj) or MemberExpression (obj.nested)
	// This excludes bare $ or $ in other expression contexts
	const isObjectValid =
		typeof object === 'object' &&
		object !== null &&
		'type' in object &&
		(object.type === 'Identifier' || object.type === 'MemberExpression');

	return isPropertyDollar && !isObjectDollar && isObjectValid;
};

/**
 * Validates that the $ identifier is only used in allowed contexts.
 * This prevents user errors like `{{ $ }}` which would return the function object itself.
 *
 * Allowed contexts:
 * - As a function call: $()
 * - As a property name: obj.$ (where $ is a valid property name in JavaScript)
 *
 * Disallowed contexts:
 * - Bare identifier: $
 * - As object in member expression: $.property
 * - In expressions: "prefix" + $, [1, 2, $], etc.
 */
export const DollarSignValidator: ASTAfterHook = (ast, _dataNode) => {
	astVisit(ast, {
		visitIdentifier(path) {
			this.traverse(path);
			const node = path.node;

			// Only check for the exact identifier '$'
			if (node.name !== '$') return;

			// Runtime type checking since path properties are typed as 'any'
			const parent: unknown = path.parent;

			// Check if parent is a path object with a 'name' property
			if (typeof parent !== 'object' || parent === null || !('name' in parent)) {
				throw new ExpressionError(DOLLAR_SIGN_ERROR);
			}

			// Allow $ when it's the callee: $()
			// parent.name === 'callee' means the parent path represents the callee field
			if (parent.name === 'callee') {
				return;
			}

			// Block when $ is the object in a MemberExpression: $.something
			// parent.name === 'object' means the parent path represents the object field
			if (parent.name === 'object') {
				throw new ExpressionError(DOLLAR_SIGN_ERROR);
			}

			// Check if $ is the property of a MemberExpression: obj.$
			// For obj.$: parent.name is 'expression' and grandparent has ExpressionStatement
			// The ExpressionStatement should contain a MemberExpression with $ as property
			if ('parent' in parent && typeof parent.parent === 'object' && parent.parent !== null) {
				const grandparent = parent.parent;
				if (
					'value' in grandparent &&
					typeof grandparent.value === 'object' &&
					grandparent.value !== null
				) {
					const gpNode = grandparent.value;
					// ExpressionStatement has an 'expression' field containing the actual expression
					if ('type' in gpNode && gpNode.type === 'ExpressionStatement' && 'expression' in gpNode) {
						// Check if this is a valid property access like obj.$
						if (isValidDollarPropertyAccess(gpNode.expression)) {
							return;
						}
					}
					// StrictFunctionSanitizer moves the expression into the argument of a return statement
					if ('type' in gpNode && gpNode.type === 'ReturnStatement' && 'argument' in gpNode) {
						if (isValidDollarPropertyAccess(gpNode.argument)) {
							return;
						}
					}
				}
			}

			// Disallow all other cases (bare $, $ in expressions, etc.)
			throw new ExpressionError(DOLLAR_SIGN_ERROR);
		},
	});
};

const isPlainLiteralKey = (node: { type: string; value?: unknown }) =>
	node.type === 'StringLiteral' ||
	node.type === 'NumericLiteral' ||
	(node.type === 'Literal' && (typeof node.value === 'string' || typeof node.value === 'number'));

const assertSafeStaticKey = (key: unknown) => {
	if (!isSafeExpressionProperty(String(key))) {
		throw new ExpressionError(`Cannot access "${String(key)}" due to security concerns`);
	}
};

/**
 * Compiles every expression containing a non-arrow function in strict mode, so a
 * function called without a receiver gets `this === undefined` instead of the host
 * `globalThis`. The expression is wrapped in an arrow function, which keeps the
 * lexical `this` (the expression data) and `arguments` unchanged.
 */
export const StrictFunctionSanitizer: ASTBeforeHook = (ast) => {
	let hasNonArrowFunction = false;
	astVisit(ast, {
		visitFunction(path) {
			if (path.node.type !== 'ArrowFunctionExpression') {
				hasNonArrowFunction = true;
				return false;
			}
			this.traverse(path);
			return undefined;
		},
	});
	if (!hasNonArrowFunction) return;

	for (const statement of ast.program.body) {
		if (statement.type !== 'ExpressionStatement') continue;
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
		statement.expression = b.callExpression(
			b.arrowFunctionExpression(
				[],
				b.blockStatement([
					b.expressionStatement(b.literal('use strict')),
					// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
					b.returnStatement(statement.expression as any),
				]),
			),
			[],
		) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
	}
};

export const PrototypeSanitizer: ASTAfterHook = (ast, dataNode) => {
	astVisit(ast, {
		visitMemberExpression(path) {
			this.traverse(path);
			const node = path.node;
			if (!node.computed) {
				// This is static, so we're safe to error here
				if (node.property.type !== 'Identifier') {
					throw new ExpressionError(
						`Unknown property type ${node.property.type} while sanitising expression`,
					);
				}

				assertSafeStaticKey(node.property.name);
			} else if (isPlainLiteralKey(node.property)) {
				// Check any static strings against our forbidden list
				assertSafeStaticKey((node.property as { value: unknown }).value);
			} else {
				// Not a plain literal (e.g. a template literal or any other expression),
				// so the resolved key has to be checked at runtime
				// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment
				node.property = b.callExpression(b.memberExpression(dataNode, sanitizerIdentifier), [
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					node.property as any,
				]) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
			}
		},
		visitObjectPattern(path) {
			this.traverse(path);
			for (const property of path.node.properties) {
				if (property.type !== 'Property' && property.type !== 'ObjectProperty') continue;
				if (!property.computed && property.key.type === 'Identifier') {
					assertSafeStaticKey(property.key.name);
				} else if (isPlainLiteralKey(property.key)) {
					assertSafeStaticKey((property.key as { value: unknown }).value);
				} else {
					property.computed = true;
					// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment
					property.key = b.callExpression(b.memberExpression(dataNode, sanitizerIdentifier), [
						// eslint-disable-next-line @typescript-eslint/no-explicit-any
						property.key as any,
					]) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
				}
			}
		},
	});
};

// eslint-disable-next-line @typescript-eslint/unbound-method -- always invoked with .call
const symbolValueOf = Symbol.prototype.valueOf;

/**
 * Runtime check for computed property keys. The key is coerced the same way a
 * property access would coerce it, and the coerced key is returned so a value
 * with a custom `toString` cannot resolve to a different name after the check.
 */
export const sanitizer = (value: unknown): string | symbol => {
	const key =
		typeof value === 'symbol'
			? value
			: value instanceof Symbol
				? symbolValueOf.call(value)
				: String(value);
	if (typeof key === 'string' && !isSafeExpressionProperty(key)) {
		throw new ExpressionError(`Cannot access "${key}" due to security concerns`);
	}
	return key;
};
