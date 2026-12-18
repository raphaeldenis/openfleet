const SYNCHRONOUS_PROCESS_STARTERS = new Set(['execFileSync', 'execSync', 'spawnSync', 'execFile']);
const SECRET_NAME = /token|secret|passw(or)?d|api_?key|credential|authorization|private_?key/i;
const LOGGER_NAMES = new Set(['console']);

function calleeName(callExpression) {
  const { callee } = callExpression;
  if (callee.type === 'Identifier') return callee.name;
  const isNamedMember = callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier';
  return isNamedMember ? callee.property.name : undefined;
}

function isMemberOf(callee, objectName, propertyName) {
  const isNamedMember = callee.type === 'MemberExpression' && !callee.computed;
  if (!isNamedMember) return false;
  const isObject = callee.object.type === 'Identifier' && callee.object.name === objectName;
  const isProperty = callee.property.type === 'Identifier' && (propertyName === undefined || callee.property.name === propertyName);
  return isObject && isProperty;
}

function propertyKeyName(property) {
  if (property.type !== 'Property') return undefined;
  if (property.key.type === 'Identifier') return property.key.name;
  return property.key.type === 'Literal' ? String(property.key.value) : undefined;
}

function isStaticallyKnownNoOptions(argument) {
  return ['Literal', 'TemplateLiteral', 'ArrayExpression'].includes(argument.type);
}

function unwrapTypeAssertions(expression) {
  const isWrapper = ['TSNonNullExpression', 'TSAsExpression', 'TSTypeAssertion', 'TSSatisfiesExpression'].includes(expression.type);
  return isWrapper ? unwrapTypeAssertions(expression.expression) : expression;
}

function isChildPidRead(expression) {
  const unwrapped = unwrapTypeAssertions(expression);
  if (unwrapped.type === 'UnaryExpression') return isChildPidRead(unwrapped.argument);
  const isPidMember = unwrapped.type === 'MemberExpression' && !unwrapped.computed && unwrapped.property.name === 'pid';
  const isCurrentProcessPid = isPidMember && unwrapped.object.type === 'Identifier' && unwrapped.object.name === 'process';
  return isPidMember && !isCurrentProcessPid;
}

function isForcedWithAssertion(expression) {
  if (expression.type === 'UnaryExpression') return isForcedWithAssertion(expression.argument);
  return expression.type === 'TSNonNullExpression';
}

function collectIdentifierNames(node, names = []) {
  if (node === null || typeof node !== 'object') return names;
  if (Array.isArray(node)) {
    node.forEach((child) => collectIdentifierNames(child, names));
    return names;
  }
  if (node.type === 'Identifier') names.push(node.name);
  for (const [key, child] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    collectIdentifierNames(child, names);
  }
  return names;
}

const execNeedsTimeout = {
  create(context) {
    return {
      CallExpression(node) {
        if (!SYNCHRONOUS_PROCESS_STARTERS.has(calleeName(node))) return;
        const optionObjects = node.arguments.filter((argument) => argument.type === 'ObjectExpression');
        const hasOnlyStaticArguments = node.arguments.every(isStaticallyKnownNoOptions);
        const startedWithoutOptions = optionObjects.length === 0 && hasOnlyStaticArguments;
        const optionsWithoutTimeout = optionObjects.length > 0 && optionObjects.every((options) => {
          const hasSpread = options.properties.some((property) => property.type === 'SpreadElement');
          const hasTimeout = options.properties.some((property) => propertyKeyName(property) === 'timeout');
          return !hasSpread && !hasTimeout;
        });
        if (startedWithoutOptions || optionsWithoutTimeout) {
          context.report({ node, message: `${calleeName(node)} runs without a timeout option; a hung child blocks the caller forever.` });
        }
      },
    };
  },
};

const killNeedsValidatedPid = {
  create(context) {
    return {
      CallExpression(node) {
        if (!isMemberOf(node.callee, 'process', 'kill')) return;
        const [pidArgument] = node.arguments;
        if (pidArgument === undefined) return;
        const isUnvalidated = isForcedWithAssertion(pidArgument) || isChildPidRead(pidArgument);
        if (isUnvalidated) {
          context.report({ node, message: 'process.kill receives a pid that is not validated; check it is a positive integer first (an undefined pid becomes NaN or targets the caller).' });
        }
      },
    };
  },
};

const noEmptyCatch = {
  create(context) {
    return {
      CatchClause(node) {
        const hasNoStatement = node.body.body.length === 0;
        const bodyText = context.sourceCode.getText(node.body);
        const hasExplainingComment = /\/\/|\/\*/.test(bodyText);
        if (hasNoStatement && !hasExplainingComment) {
          context.report({ node, message: 'Empty catch swallows the error; handle it, rethrow it, or write a comment inside saying why ignoring it is safe.' });
        }
      },
    };
  },
};

const NOTICE_TYPE_NAMES = new Set(['Notice', 'NoticeField']);

function isNoticeTypeAnnotation(typeAnnotation) {
  const isTypeReference = typeAnnotation.type === 'TSTypeReference' && typeAnnotation.typeName.type === 'Identifier';
  return isTypeReference && NOTICE_TYPE_NAMES.has(typeAnnotation.typeName.name);
}

function reportCastToNotice(context, node) {
  if (!isNoticeTypeAnnotation(node.typeAnnotation)) return;
  context.report({ node, message: 'A cast to Notice or NoticeField skips the neutralisation of a free text; build the notice with notice() and field() from sessions/daemonNotice.ts.' });
}

const noNoticeCast = {
  create(context) {
    return {
      TSAsExpression: (node) => reportCastToNotice(context, node),
      TSTypeAssertion: (node) => reportCastToNotice(context, node),
    };
  },
};

const noSecretLogging = {
  create(context) {
    return {
      CallExpression(node) {
        const isLoggerCall = node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && LOGGER_NAMES.has(node.callee.object.name);
        if (!isLoggerCall) return;
        const secretName = collectIdentifierNames(node.arguments).find((name) => SECRET_NAME.test(name));
        if (secretName !== undefined) {
          context.report({ node, message: `"${secretName}" looks like a secret and is passed to a logger; log a redacted marker instead.` });
        }
      },
    };
  },
};

export default {
  meta: { name: 'of' },
  rules: {
    'exec-needs-timeout': execNeedsTimeout,
    'kill-needs-validated-pid': killNeedsValidatedPid,
    'no-empty-catch': noEmptyCatch,
    'no-notice-cast': noNoticeCast,
    'no-secret-logging': noSecretLogging,
  },
};
