import ts from 'typescript';

export type ClassUrlResolution={value:string;kind:'same_class_readonly_literal';field:string;class_name:string|null;declaration_line:number;declaration_end_line:number};
const unwrap=(expression:ts.Expression):ts.Expression=>ts.isParenthesizedExpression(expression)||ts.isAsExpression(expression)||ts.isTypeAssertionExpression(expression)||ts.isNonNullExpression(expression)?unwrap(expression.expression):expression;

/** Resolve only an instance readonly literal on the lexical owner of `this`; never evaluate code. */
export function resolveReadonlyClassUrl(input:ts.Expression|undefined,ast:ts.SourceFile):ClassUrlResolution|null {
 if(!input)return null;const expression=unwrap(input);
 if(!ts.isPropertyAccessExpression(expression)||unwrap(expression.expression).kind!==ts.SyntaxKind.ThisKeyword)return null;
 let owner:ts.Node|undefined=expression.parent;
 while(owner&&!ts.isClassDeclaration(owner)&&!ts.isClassExpression(owner)){
  if(ts.isFunctionDeclaration(owner)||ts.isFunctionExpression(owner))return null; // A new dynamic `this` binding.
  owner=owner.parent;
 }
 if(!owner)return null;
 const field=expression.name.text;
 const members=owner.members.filter(member=>member.name&&(ts.isIdentifier(member.name)||ts.isStringLiteral(member.name))&&member.name.text===field);
 if(members.length!==1||!ts.isPropertyDeclaration(members[0]!))return null;
 const declaration=members[0];const modifiers=ts.getModifiers(declaration)??[];
 if(!modifiers.some(m=>m.kind===ts.SyntaxKind.ReadonlyKeyword)||modifiers.some(m=>m.kind===ts.SyntaxKind.StaticKeyword)||ts.getDecorators(declaration)?.length||!declaration.initializer||!ts.isStringLiteralLike(unwrap(declaration.initializer)))return null;
 const initializer=unwrap(declaration.initializer) as ts.StringLiteralLike;
 const targetsField=(node:ts.Node):boolean=>{
  if(ts.isPropertyAccessExpression(node))return unwrap(node.expression).kind===ts.SyntaxKind.ThisKeyword&&node.name.text===field;
  if(ts.isElementAccessExpression(node)){if(unwrap(node.expression).kind!==ts.SyntaxKind.ThisKeyword)return false;const key=node.argumentExpression;return !key||!ts.isStringLiteralLike(key)||key.text===field;}
  let found=false;ts.forEachChild(node,child=>{if(targetsField(child))found=true;});return found;
 };
 let mutable=false;
 const check=(node:ts.Node):void=>{
  if(node!==owner&&(ts.isClassDeclaration(node)||ts.isClassExpression(node)||ts.isFunctionExpression(node)||ts.isFunctionDeclaration(node)))return;
  if(ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment&&targetsField(node.left))mutable=true;
  if((ts.isPrefixUnaryExpression(node)||ts.isPostfixUnaryExpression(node))&&(node.operator===ts.SyntaxKind.PlusPlusToken||node.operator===ts.SyntaxKind.MinusMinusToken)&&targetsField(node.operand))mutable=true;
  if(ts.isDeleteExpression(node)&&targetsField(node.expression))mutable=true;
  if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&['Object.assign','Object.defineProperty','Reflect.set','Reflect.defineProperty'].includes(node.expression.getText(ast))&&node.arguments[0]&&unwrap(node.arguments[0]).kind===ts.SyntaxKind.ThisKeyword)mutable=true;
  ts.forEachChild(node,check);
 };check(owner);if(mutable)return null;
 return {value:initializer.text,kind:'same_class_readonly_literal',field,class_name:owner.name?.text??null,declaration_line:ast.getLineAndCharacterOfPosition(declaration.getStart(ast)).line+1,declaration_end_line:ast.getLineAndCharacterOfPosition(declaration.end).line+1};
}
