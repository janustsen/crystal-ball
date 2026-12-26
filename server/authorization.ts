import {timingSafeEqual} from 'node:crypto';

const encoder=new TextEncoder();
export function matchesAuthorization(request:Request,expected:string){
 const actual=request.headers.get('authorization');
 if(!actual||!expected)return false;
 const a=encoder.encode(actual),b=encoder.encode(expected);
 return a.byteLength===b.byteLength&&timingSafeEqual(a,b);
}
